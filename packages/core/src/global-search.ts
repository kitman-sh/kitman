import * as Schema from 'effect/Schema'
import { Numeric } from './schema'

const GlobalSearchKinds = ['task', 'loop', 'runner'] as const

export type GlobalSearchKind = (typeof GlobalSearchKinds)[number]

export const GlobalSearchQuery = Schema.Struct({
  query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  limit: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(50))),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_096)))
})

export type GlobalSearchQuery = (typeof GlobalSearchQuery)['Type']

const GlobalSearchTarget = Schema.Union([
  Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(512),
    Schema.isPattern(new RegExp('^/work/tasks/[^\\\\\\s/?]+$', 'u'))
  ),
  Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(512),
    Schema.isPattern(new RegExp('^/loops(?:[/?][^\\\\\\s]*)?$', 'u'))
  ),
  Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(512),
    Schema.isPattern(new RegExp('^/agents(?:[/?][^\\\\\\s]*)?$', 'u'))
  )
])

export const GlobalSearchItem = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  kind: Schema.Literals(GlobalSearchKinds),
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  subtitle: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  to: GlobalSearchTarget
})

export type GlobalSearchItem = (typeof GlobalSearchItem)['Type']

const GlobalSearchPageInfo = Schema.Union([
  Schema.Struct({
    limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(50)),
    hasNextPage: Schema.Literal(false)
  }),
  Schema.Struct({
    limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(50)),
    hasNextPage: Schema.Literal(true),
    nextCursor: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_096))
  })
])

type GlobalSearchPageInfo = (typeof GlobalSearchPageInfo)['Type']

export const GlobalSearchPage = Schema.Struct({
  scope: Schema.Struct({
    workspaceId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
    teamId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))
  }),
  query: Schema.String.check(Schema.isMaxLength(200)),
  items: Schema.Array(GlobalSearchItem).check(Schema.isMaxLength(50)),
  pageInfo: GlobalSearchPageInfo,
  completeness: Schema.Union([Schema.Literal('complete'), Schema.Literal('partial')])
})

export type GlobalSearchPage = (typeof GlobalSearchPage)['Type']
