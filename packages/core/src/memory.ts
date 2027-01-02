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

/** A rule agents follow, or a taste: what a person prefers in what people see or read, which PMs answer from. */
export const MemoryKinds = ['rule', 'taste'] as const

export const DefaultMemoryKind = 'rule' satisfies (typeof MemoryKinds)[number]

export const MemoryKind = Schema.Literals(MemoryKinds)

export const MemoryScopes = ['workspace', 'repository', 'loop', 'kit', 'team', 'task', 'vision', 'mission'] as const

/** Memory about a Vision or a Mission, which its own reviewers accept, edit and deprecate. */
export const MemorySubjectScopes = ['vision', 'mission'] as const

export type MemorySubjectScope = (typeof MemorySubjectScopes)[number]

export const isMemorySubjectScope = (scope: string): scope is MemorySubjectScope =>
  scope === 'vision' || scope === 'mission'

export const MemoryScope = Schema.Literals(MemoryScopes)

export const MemoryConfidences = ['low', 'medium', 'high'] as const

export const DefaultMemoryConfidence = 'medium' satisfies (typeof MemoryConfidences)[number]

export const MemoryConfidence = Schema.Union([Schema.Literal('low'), Schema.Literal('medium'), Schema.Literal('high')])

export const MemorySourceType = Schema.Union([
  Schema.Literal('user'),
  Schema.Literal('agent'),
  Schema.Literal('session'),
  Schema.Literal('context_pack'),
  Schema.Literal('run'),
  Schema.Literal('decision')
])

export const MaxMemoryContentLength = 10_000

export const DefaultMemoryListLimit = 50

export const MaxMemoryListLimit = 100

export const MemoryContent = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MaxMemoryContentLength))

export const Memory = Schema.Struct({
  id: Id,
  workspaceId: Id,
  scopeType: MemoryScope,
  scopeId: Id,
  kind: MemoryKind,
  content: MemoryContent,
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

/** Either a scope, or the Vision or Mission the Memory is about. */
export const MemoryPropose = Schema.Struct({
  scopeType: Schema.optionalKey(MemoryScope),
  scopeId: Schema.optionalKey(Id),
  visionId: Schema.optionalKey(Id),
  missionId: Schema.optionalKey(Id),
  /** `rule` when left out. */
  kind: Schema.optionalKey(MemoryKind),
  content: MemoryContent,
  confidence: Schema.optionalKey(MemoryConfidence),
  sourceType: Schema.optionalKey(MemorySourceType),
  sourceId: Schema.optionalKey(Id)
})

/** New words for proposed Memory, or for accepted Memory about a Vision or Mission. */
export const MemoryEdit = Schema.Struct({ content: MemoryContent })

/** Tells nothing of the open proposal that already says this, which only its reviewers see. */
export const MemoryAlreadyProposed = Schema.Struct({ status: Schema.Literal('already_proposed') })

export const MemoryWritten = Schema.Union([Memory, MemoryAlreadyProposed])

export const normalizedMemoryText = (text: string) =>
  // Upper case first, as it folds letters lower case alone keeps apart, such as ß and ss.
  text.trim().replace(/\s+/gu, ' ').toUpperCase().toLowerCase()

export const MemoryListQuery = Schema.Struct({
  status: Schema.optionalKey(MemoryStatus),
  /** Every kind when left out. */
  kind: Schema.optionalKey(MemoryKind),
  scopeType: Schema.optionalKey(MemoryScope),
  scopeId: Schema.optionalKey(Id),
  visionId: Schema.optionalKey(Id),
  missionId: Schema.optionalKey(Id),
  limit: Schema.optionalKey(
    Numeric.check(isWholeNumber, Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MaxMemoryListLimit))
  ),
  /** A previous page's `nextCursor`. */
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)))
})

/** Who may review Memory about the listed Vision or Mission: the reader, and whether anyone. */
export const MemorySubjectReview = Schema.Struct({ reviewer: Schema.Boolean, hasReviewer: Schema.Boolean })

export const MemoryList = Schema.Struct({
  items: Schema.Array(Memory),
  /** Lists the older Memory past this page; absent on the last page. */
  nextCursor: Schema.optionalKey(Schema.String),
  review: Schema.optionalKey(MemorySubjectReview)
})

/** The scope a proposal or list names, from its scope or its visionId or missionId: empty when it names none, undefined when it names several. */
export function memoryScopeOf(input: {
  readonly scopeType?: MemoryScope | undefined
  readonly scopeId?: string | undefined
  readonly visionId?: string | undefined
  readonly missionId?: string | undefined
}): { readonly scopeType?: MemoryScope; readonly scopeId?: string } | undefined {
  const named = [
    input.scopeType !== undefined || input.scopeId !== undefined,
    input.visionId !== undefined,
    input.missionId !== undefined
  ]

  if (named.filter(Boolean).length > 1) return undefined

  if (input.visionId !== undefined) return { scopeType: 'vision', scopeId: input.visionId }

  if (input.missionId !== undefined) return { scopeType: 'mission', scopeId: input.missionId }

  return {
    ...(input.scopeType === undefined ? undefined : { scopeType: input.scopeType }),
    ...(input.scopeId === undefined ? undefined : { scopeId: input.scopeId })
  }
}

export const MemoryTransitionResult = Schema.Struct({ memory: Memory })

export const MemoryWithdrawal = Schema.Struct({ id: Id, withdrawn: Schema.Literal(true) })

export type MemoryStatus = (typeof MemoryStatus)['Type']

export type MemoryEdit = (typeof MemoryEdit)['Type']

export type MemoryScope = (typeof MemoryScope)['Type']

export type MemoryKind = (typeof MemoryKind)['Type']

export type MemoryConfidence = (typeof MemoryConfidence)['Type']

export type MemorySourceType = (typeof MemorySourceType)['Type']

export type Memory = (typeof Memory)['Type']

export type MemoryPropose = (typeof MemoryPropose)['Type']

export type MemoryAlreadyProposed = (typeof MemoryAlreadyProposed)['Type']

export type MemoryWritten = (typeof MemoryWritten)['Type']

export type MemoryListQuery = (typeof MemoryListQuery)['Type']

export type MemoryList = (typeof MemoryList)['Type']

export type MemorySubjectReview = (typeof MemorySubjectReview)['Type']

export type MemoryTransitionResult = (typeof MemoryTransitionResult)['Type']

export type MemoryWithdrawal = (typeof MemoryWithdrawal)['Type']
