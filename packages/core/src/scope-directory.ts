import * as Schema from 'effect/Schema'
import { guard, Numeric, isWholeNumber } from './schema'
import * as Data from 'effect/Data'

export const ScopeDirectoryPageSize = 50

export const ScopeDirectoryPageSizeMaximum = 100

export const ScopeDirectoryIncludedMaximum = 8

export const ScopeDirectoryIdMaximum = 128

export const ScopeDirectoryCursorMaximum = 512

export const ScopeDirectoryId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(ScopeDirectoryIdMaximum))

export const WorkspaceSelectorItem = Schema.Struct({
  id: ScopeDirectoryId,
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))
})

export const TeamSelectorItem = Schema.Struct({
  id: ScopeDirectoryId,
  workspaceId: ScopeDirectoryId,
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))
})

export const ScopeDirectoryPageInfo = Schema.Union([
  Schema.Struct({ hasNextPage: Schema.Literal(false) }),
  Schema.Struct({
    hasNextPage: Schema.Literal(true),
    endCursor: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(ScopeDirectoryCursorMaximum))
  })
])

export const WorkspaceSelectorPage = Schema.Struct({
  items: Schema.Array(WorkspaceSelectorItem).check(Schema.isMaxLength(ScopeDirectoryPageSizeMaximum)),
  included: Schema.Array(WorkspaceSelectorItem).check(Schema.isMaxLength(ScopeDirectoryIncludedMaximum)),
  pageInfo: ScopeDirectoryPageInfo
})

export const TeamSelectorPage = Schema.Struct({
  items: Schema.Array(TeamSelectorItem).check(Schema.isMaxLength(ScopeDirectoryPageSizeMaximum)),
  included: Schema.Array(TeamSelectorItem).check(Schema.isMaxLength(ScopeDirectoryIncludedMaximum)),
  pageInfo: ScopeDirectoryPageInfo
})

export const ScopeDirectoryPageQuery = Schema.Struct({
  limit: Schema.optionalKey(
    Numeric.check(
      isWholeNumber,
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(ScopeDirectoryPageSizeMaximum)
    )
  ),
  cursor: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(ScopeDirectoryCursorMaximum))
  ),
  includeIds: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2_000)))
})

class ScopeDirectoryParseError extends Data.TaggedError('ScopeDirectoryParseError')<{ readonly message: string }> {
  constructor(message: string) {
    super({ message })
  }
}

function parsePage<S extends Schema.ConstraintDecoder<unknown>, ValueType>(
  schema: S,
  value: ValueType,
  expectedWorkspaceId?: string
): S['Type'] {
  if (!guard(schema)(value)) throw new ScopeDirectoryParseError('Invalid scope directory page')

  // SAFETY: both selector page schemas define `items` and `included` entries with an id and optional workspaceId.
  const page = value as {
    items: Array<{ id: string; workspaceId?: string }>
    included: Array<{ id: string; workspaceId?: string }>
  }

  const ids = [...page.items, ...page.included].map(item => item.id)

  if (new Set(ids).size !== ids.length) throw new ScopeDirectoryParseError('Duplicate scope directory item')

  if (
    expectedWorkspaceId !== undefined &&
    [...page.items, ...page.included].some(item => item.workspaceId !== expectedWorkspaceId)
  ) {
    throw new ScopeDirectoryParseError('Team belongs to a different workspace')
  }

  return value
}

export const parseWorkspaceSelectorPage = <ValueType>(value: ValueType) => parsePage(WorkspaceSelectorPage, value)

export const parseTeamSelectorPage = <ValueType>(value: ValueType, workspaceId: string) =>
  parsePage(TeamSelectorPage, value, workspaceId)

export type WorkspaceSelectorItem = (typeof WorkspaceSelectorItem)['Type']

export type TeamSelectorItem = (typeof TeamSelectorItem)['Type']

export type WorkspaceSelectorPage = (typeof WorkspaceSelectorPage)['Type']

export type TeamSelectorPage = (typeof TeamSelectorPage)['Type']

export type ScopeDirectoryPageInfo = (typeof ScopeDirectoryPageInfo)['Type']
