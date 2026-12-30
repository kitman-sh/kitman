import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'

export const ReviewFindingFates = [
  'open',
  'fixed',
  'changed',
  'still_there',
  'dismissed',
  'out_of_scope',
  'merged_unfixed',
  'abandoned'
] as const

export const ReviewFindingOpenFates = ['open', 'changed', 'still_there'] as const

export const ReviewFindingSeverities = ['blocker', 'major', 'minor'] as const

export const ReviewFindingFate = Schema.Literals(ReviewFindingFates)

export const ReviewFindingSeverity = Schema.Literals(ReviewFindingSeverities)

export const ReviewFindingFateEntry = Schema.Struct({
  fate: ReviewFindingFate,
  at: Timestamp,
  source: Schema.String.check(Schema.isMinLength(1))
})

export const ReviewFinding = Schema.Struct({
  reviewLineage: Schema.String.check(Schema.isMinLength(1)),
  findingId: Schema.String.check(Schema.isMinLength(1)),
  reviewRunId: Id,
  taskId: Schema.optionalKey(Id),
  changeRequestId: Schema.optionalKey(Id),
  raisedBy: Schema.Array(Id),
  seats: Schema.Array(Schema.String),
  severity: ReviewFindingSeverity,
  blocking: Schema.Boolean,
  fate: ReviewFindingFate,
  fateHistory: Schema.Array(ReviewFindingFateEntry)
})

export const ReviewFindingList = Schema.Struct({
  items: Schema.Array(ReviewFinding),
  nextCursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

export type ReviewFindingFate = (typeof ReviewFindingFate)['Type']

export type ReviewFindingSeverity = (typeof ReviewFindingSeverity)['Type']

export type ReviewFindingFateEntry = (typeof ReviewFindingFateEntry)['Type']

export type ReviewFinding = (typeof ReviewFinding)['Type']

export type ReviewFindingList = (typeof ReviewFindingList)['Type']
