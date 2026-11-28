import { guard } from './schema'
import { describe, expect, test } from 'vitest'
import { GlobalSearchPage, GlobalSearchQuery } from './global-search'

describe('Global Search contract', () => {
  test('accepts a bounded query and an opaque continuation cursor', () => {
    expect(guard(GlobalSearchQuery)({ query: 'blocked release', limit: 24 })).toBe(true)
    expect(guard(GlobalSearchQuery)({ query: '', limit: 24 })).toBe(true)
    expect(guard(GlobalSearchQuery)({ query: 'x', limit: 51 })).toBe(false)
    expect(guard(GlobalSearchQuery)({ query: 'x', cursor: 'x'.repeat(4_097) })).toBe(false)
  })

  test('returns only ranked candidates with truthful continuation and scope', () => {
    const page = {
      scope: { workspaceId: 'workspace-1', teamId: 'team-1' },
      query: 'release',
      items: [
        {
          id: 'task/1',
          kind: 'task',
          title: 'Release readiness',
          subtitle: 'ready / high',
          to: '/work/tasks/ENG-1'
        }
      ],
      pageInfo: { limit: 24, hasNextPage: true, nextCursor: 'opaque' },
      completeness: 'partial'
    }

    expect(guard(GlobalSearchPage)(page)).toBe(true)
    expect(guard(GlobalSearchPage)({ ...page, completeness: 'complete' })).toBe(true)
    expect(guard(GlobalSearchPage)({ ...page, items: [{ ...page.items[0], to: 'javascript:alert(1)' }] })).toBe(false)
    expect(guard(GlobalSearchPage)({ ...page, pageInfo: { limit: 24, hasNextPage: false, nextCursor: 'bad' } })).toBe(
      false
    )
  })
})
