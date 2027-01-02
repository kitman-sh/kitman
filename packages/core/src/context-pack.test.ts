import type * as Schema from 'effect/Schema'
import { jsonSchema } from './schema'
import type { JsonValue } from './runtime-type'
import { describe, expect, test } from 'vitest'
import {
  ContextPack,
  ContextPackGenerate,
  ContextPackIndexEntryKinds,
  ContextPackLatestQuery,
  ContextPackModes,
  ContextPackRelatedModes,
  ContextPackRelevanceSummary,
  ContextPackResult,
  ContextPackRetrievalRefKinds,
  DefaultContextPackMode,
  normalizeContextPackVerificationCommands
} from './context-pack'

type SchemaProperties = { readonly [field: string]: JsonValue }

function schemaProperties(schema: Schema.Top) {
  // SAFETY: these contracts are Structs, whose JSON Schema is an object schema.
  return (jsonSchema(schema).properties ?? {}) as SchemaProperties
}

function requiredFields(schema: Schema.Top) {
  // SAFETY: as above.
  return (jsonSchema(schema).required ?? []) as readonly string[]
}

describe('ContextPack core contracts', () => {
  test('defines fixed modes shared with context assembly', () => {
    expect(ContextPackModes).toEqual(['planning', 'implementation', 'debugging', 'review', 'handoff'])
    expect(DefaultContextPackMode).toBe('implementation')
  })

  test('normalizes only structured verification command evidence', () => {
    expect(normalizeContextPackVerificationCommands(['  bun test packages/core  ', '   ', 42])).toEqual([
      'bun test packages/core'
    ])
    expect(normalizeContextPackVerificationCommands({ verificationCommandsAvailable: true })).toEqual([])
  })

  test('represents immutable stored ContextPack metadata and content', () => {
    const properties = schemaProperties(ContextPack)

    expect(Object.keys(properties)).toEqual(
      expect.arrayContaining([
        'contextPackId',
        'workspaceId',
        'teamId',
        'taskId',
        'mode',
        'contentMarkdown',
        'includedKitIds',
        'includedMemoryIds',
        'includedDecisionIds',
        'includedProposalIds',
        'includedSessionIds',
        'launchBrief',
        'contextIndex',
        'retrievalRefs',
        'relevanceSummary',
        'budget',
        'createdByActorType',
        'createdByActorId',
        'createdAt'
      ])
    )
    expect(Object.keys(properties)).not.toEqual(expect.arrayContaining(['updatedAt', 'deletedAt']))
  })

  test('uses small response contracts for create, get, and latest flows', () => {
    expect(Object.keys(schemaProperties(ContextPackResult))).toEqual([
      'contextPackId',
      'mode',
      'contentMarkdown',
      'launchBrief',
      'contextIndex',
      'retrievalRefs',
      'relevanceSummary',
      'budget',
      'includedDecisionIds',
      'includedProposalIds'
    ])
    expect(requiredFields(ContextPackResult)).toEqual(
      expect.arrayContaining(['contextPackId', 'mode', 'contentMarkdown'])
    )
  })

  test('defines structured index and retrieval reference kinds', () => {
    expect(ContextPackIndexEntryKinds).toEqual([
      'task',
      'team',
      'kit',
      'memory',
      'decision',
      'session',
      'session_update',
      'proposal',
      'task_dependency',
      'repo_binding',
      'agent_environment',
      'loop_step'
    ])
    expect(ContextPackRetrievalRefKinds).toEqual([
      'kit',
      'memory',
      'decision',
      'session',
      'session_update',
      'proposal',
      'task_dependency',
      'repo_binding',
      'agent_environment',
      'loop_step'
    ])
  })

  test('supports optional mode on generate and latest queries', () => {
    expect(Object.keys(schemaProperties(ContextPackGenerate))).toEqual(['mode'])
    expect(Object.keys(schemaProperties(ContextPackLatestQuery))).toEqual(['mode'])
    expect(requiredFields(ContextPackGenerate)).toEqual([])
    expect(requiredFields(ContextPackLatestQuery)).toEqual([])
  })

  test('supports optional id-only relatedRefs and relatedMode on ContextPackRelevanceSummary', () => {
    expect(ContextPackRelatedModes).toEqual(['hybrid', 'lexical_only', 'unavailable'])
    expect(Object.keys(schemaProperties(ContextPackRelevanceSummary))).toEqual(
      expect.arrayContaining(['relatedRefs', 'relatedMode'])
    )
    expect(requiredFields(ContextPackRelevanceSummary)).not.toEqual(
      expect.arrayContaining(['relatedRefs', 'relatedMode'])
    )
  })
})
