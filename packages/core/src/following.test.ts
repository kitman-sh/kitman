import { guard } from './schema'
import { describe, expect, test } from 'vitest'
import { FollowList, FollowListQuery } from './following'

describe('following list contract', () => {
  test('requires bounded cursor pagination metadata', () => {
    expect(guard(FollowListQuery)({ limit: 100, cursor: 'opaque-next-page' })).toBe(true)
    expect(guard(FollowListQuery)({ limit: 101 })).toBe(false)
    expect(guard(FollowList)({ items: [], pageInfo: { limit: 100, hasNextPage: false } })).toBe(true)
    expect(
      guard(FollowList)({
        items: [],
        pageInfo: { limit: 100, hasNextPage: true, nextCursor: 'opaque-next-page' }
      })
    ).toBe(true)
    expect(guard(FollowList)({ items: [] })).toBe(false)
    expect(guard(FollowList)({ items: [], pageInfo: { limit: 100, hasNextPage: false, nextCursor: 'stale' } })).toBe(
      false
    )
  })
})
