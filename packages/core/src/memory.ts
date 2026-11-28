import * as Schema from 'effect/Schema'
import { Numeric, isWholeNumber } from './schema'
import { ActorType, Id, Timestamp } from './common'

export const MemoryStatuses = ['proposed', 'accepted', 'rejected', 'deprecated'] as const

export const DefaultMemoryStatus = 'proposed' satisfies (typeof MemoryStatuses)[number]

export const MemoryStatus = Schema.Union([
  Schema.Literal('proposed'),
  Schema.Literal('accepted'),
  Schema.Literal('rejected'),
  Schema.Literal('deprecated')
])

export const MemoryScopes = ['workspace', 'repository', 'loop', 'kit', 'team', 'task'] as const

export const MemoryScope = Schema.Literals(MemoryScopes)

export const MemoryConfidences = ['low', 'medium', 'high'] as const

export const DefaultMemoryConfidence = 'medium' satisfies (typeof MemoryConfidences)[number]

export const MemoryConfidence = Schema.Union([Schema.Literal('low'), Schema.Literal('medium'), Schema.Literal('high')])

export const MemorySourceType = Schema.Union([
  Schema.Literal('user'),
  Schema.Literal('agent'),
  Schema.Literal('session'),
  Schema.Literal('context_pack'),
  Schema.Literal('run')
])

export const MaxMemoryContentLength = 10_000

export const DefaultMemoryListLimit = 50

export const MaxMemoryListLimit = 100

export const Memory = Schema.Struct({
  id: Id,
  workspaceId: Id,
  scopeType: MemoryScope,
  scopeId: Id,
  content: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MaxMemoryContentLength)),
  status: MemoryStatus,
  confidence: MemoryConfidence,
  sourceType: Schema.optionalKey(MemorySourceType),
  sourceId: Schema.optionalKey(Id),
  createdByActorType: ActorType,
  createdByActorId: Id,
  approvedByUserId: Schema.optionalKey(Id),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export const MemoryPropose = Schema.Struct({
  scopeType: MemoryScope,
  scopeId: Id,
  content: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MaxMemoryContentLength)),
  confidence: Schema.optionalKey(MemoryConfidence),
  sourceType: Schema.optionalKey(MemorySourceType),
  sourceId: Schema.optionalKey(Id)
})

/** New words for proposed Memory, before it is reviewed. */
export const MemoryEdit = Schema.Struct({
  content: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MaxMemoryContentLength))
})

export const MemoryListQuery = Schema.Struct({
  status: Schema.optionalKey(MemoryStatus),
  scopeType: Schema.optionalKey(MemoryScope),
  scopeId: Schema.optionalKey(Id),
  limit: Schema.optionalKey(
    Numeric.check(isWholeNumber, Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MaxMemoryListLimit))
  )
})

export const MemoryList = Schema.Struct({ items: Schema.Array(Memory) })

export const MemoryTransitionResult = Schema.Struct({ memory: Memory })

export type MemoryStatus = (typeof MemoryStatus)['Type']

export type MemoryEdit = (typeof MemoryEdit)['Type']

export type MemoryScope = (typeof MemoryScope)['Type']

export type MemoryConfidence = (typeof MemoryConfidence)['Type']

export type MemorySourceType = (typeof MemorySourceType)['Type']

export type Memory = (typeof Memory)['Type']

export type MemoryPropose = (typeof MemoryPropose)['Type']

export type MemoryListQuery = (typeof MemoryListQuery)['Type']

export type MemoryList = (typeof MemoryList)['Type']

export type MemoryTransitionResult = (typeof MemoryTransitionResult)['Type']
