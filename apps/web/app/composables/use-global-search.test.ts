import type { GlobalSearchPage } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import {
  globalSearchQueryKey,
  globalSearchRequest,
  mergeGlobalSearchPages,
  requireScopedGlobalSearchPage
} from './use-global-search'

describe('global search server query boundary', () => {
  const page: GlobalSearchPage = {
    scope: { workspaceId: 'workspace-1', teamId: 'team-1' },
    query: 'release task',
    items: [],
    pageInfo: { limit: 24, hasNextPage: false },
    completeness: 'complete'
  }

  test('keys and sends the actual normalized query with its scope', () => {
    expect(
      globalSearchQueryKey({
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        query: '  release   task ',
        role: 'member'
      })
    ).toEqual(['kitman', 'global-search', 'workspace-1', 'team-1', 'release task', 'member'])
    expect(globalSearchRequest('  release   task ')).toEqual({ query: 'release task', limit: 24 })
  })

  test('rejects late responses from an old scope or query', () => {
    expect(
      requireScopedGlobalSearchPage(page, {
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        query: 'release task'
      })
    ).toBe(page)
    expect(() =>
      requireScopedGlobalSearchPage(page, {
        workspaceId: 'workspace-1',
        teamId: 'team-2',
        query: 'release task'
      })
    ).toThrow('scope changed')
    expect(() =>
      requireScopedGlobalSearchPage(page, {
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        query: 'different'
      })
    ).toThrow('query changed')
  })

  test('retains unique ranked pages and the latest continuation state', () => {
    const second: GlobalSearchPage = {
      ...page,
      items: [
        {
          id: 'task-2',
          kind: 'task',
          title: 'Release two',
          subtitle: 'ready / high',
          to: '/work/tasks/ENG-1'
        }
      ]
    }

    const first: GlobalSearchPage = {
      ...page,
      items: [
        {
          id: 'task-1',
          kind: 'task',
          title: 'Release one',
          subtitle: 'ready / high',
          to: '/work/tasks/ENG-1'
        },
        {
          id: 'task-2',
          kind: 'task',
          title: 'Release two',
          subtitle: 'ready / high',
          to: '/work/tasks/ENG-1'
        }
      ],
      pageInfo: { limit: 24, hasNextPage: true, nextCursor: 'cursor-1' },
      completeness: 'partial'
    }

    expect(mergeGlobalSearchPages([first, second])).toEqual({
      ...second,
      items: [first.items[0], first.items[1]]
    })
  })
})
