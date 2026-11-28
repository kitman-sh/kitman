import type { TeamSelectorPage } from '@kitman/core'
import { nextTick, ref } from 'vue'
import { describe, expect, test, vi } from 'vitest'
import { usePaginatedScopeDirectory } from './use-paginated-scope-directory'

const item = (index: number) => ({
  id: `team-${String(index).padStart(4, '0')}`,
  workspaceId: 'workspace-1',
  name: `Team ${index}`
})

describe('paginated scope directory', () => {
  test('keeps the initial selector bounded and can recover a failed continuation', async () => {
    const firstPage = ref<TeamSelectorPage>({
      items: Array.from({ length: 50 }, (_, index) => item(index + 1)),
      included: [item(1_001)],
      pageInfo: { hasNextPage: true, endCursor: 'team-0050' }
    })

    const pageTwo: TeamSelectorPage = {
      items: Array.from({ length: 50 }, (_, index) => item(index + 51)),
      included: [],
      pageInfo: { hasNextPage: true, endCursor: 'team-0100' }
    }

    const readPage = vi
      .fn<(cursor: string) => Promise<TeamSelectorPage>>()
      .mockRejectedValueOnce(new Error('temporary directory failure'))
      .mockResolvedValueOnce(pageTwo)

    const directory = usePaginatedScopeDirectory({
      firstPage,
      scopeKey: ref('workspace-1'),
      readPage
    })

    expect(directory.data.value).toHaveLength(51)
    await directory.loadMore()
    expect(directory.loadMoreError.value).toBeInstanceOf(Error)
    expect(directory.hasMore.value).toBe(true)

    await directory.loadMore()
    await nextTick()
    expect(readPage).toHaveBeenCalledTimes(2)
    expect(directory.loadMoreError.value).toBeNull()
    expect(directory.data.value).toHaveLength(101)
    expect(directory.hasMore.value).toBe(true)
  })

  test('discards late pages after the workspace changes', async () => {
    let resolvePage!: (page: TeamSelectorPage) => void

    const readPage = vi.fn<(cursor: string) => Promise<TeamSelectorPage>>(
      () =>
        new Promise<TeamSelectorPage>(resolve => {
          resolvePage = resolve
        })
    )

    const scopeKey = ref('workspace-1')

    const firstPage = ref<TeamSelectorPage>({
      items: [item(1)],
      included: [],
      pageInfo: { hasNextPage: true, endCursor: 'team-0001' }
    })

    const directory = usePaginatedScopeDirectory({ firstPage, scopeKey, readPage })
    const pending = directory.loadMore()
    scopeKey.value = 'workspace-2'
    await nextTick()
    resolvePage({ items: [item(2)], included: [], pageInfo: { hasNextPage: false } })
    await pending

    expect(directory.data.value.map(team => team.id)).toEqual(['team-0001'])
  })
})
