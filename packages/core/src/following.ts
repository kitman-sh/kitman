import * as Schema from 'effect/Schema'
import { isDateTime, Numeric, isWholeNumber } from './schema'

export const FollowTarget = Schema.Struct({
  kind: Schema.Literal('task'),
  taskId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))
})

const FollowEventPresets = ['attention', 'all'] as const

export const FollowEventPreset = Schema.Literals(FollowEventPresets)

export const FollowCreate = Schema.Struct({
  target: FollowTarget,
  preset: Schema.optionalKey(FollowEventPreset)
})

export const Follow = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  workspaceId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  target: FollowTarget,
  preset: FollowEventPreset,
  createdAt: Schema.String.check(isDateTime),
  updatedAt: Schema.String.check(isDateTime)
})

export const FollowListQuery = Schema.Struct({
  limit: Schema.optionalKey(
    Numeric.check(isWholeNumber, Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))
  ),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)))
})

const FollowListPageInfo = Schema.Union([
  Schema.Struct({
    limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)),
    hasNextPage: Schema.Literal(false)
  }),
  Schema.Struct({
    limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)),
    hasNextPage: Schema.Literal(true),
    nextCursor: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))
  })
])

export const FollowList = Schema.Struct({ items: Schema.Array(Follow), pageInfo: FollowListPageInfo })

export const FollowDelete = Schema.Struct({ deleted: Schema.Literal(true) })

export type FollowTarget = (typeof FollowTarget)['Type']

export type FollowEventPreset = (typeof FollowEventPreset)['Type']

export type FollowCreate = (typeof FollowCreate)['Type']

export type Follow = (typeof Follow)['Type']

export type FollowListQuery = (typeof FollowListQuery)['Type']

type FollowListPageInfo = (typeof FollowListPageInfo)['Type']

export type FollowList = (typeof FollowList)['Type']

export type FollowDelete = (typeof FollowDelete)['Type']
