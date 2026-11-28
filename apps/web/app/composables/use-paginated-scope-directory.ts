import type { ScopeDirectoryPageInfo } from '@kitman/core'
import { computed, ref, shallowRef, watch, type Ref } from 'vue'

type SelectorPage<Item> = {
  readonly items: readonly Item[]
  readonly included: readonly Item[]
  readonly pageInfo: ScopeDirectoryPageInfo
}

export function usePaginatedScopeDirectory<Item extends { readonly id: string }>(input: {
  readonly firstPage: Ref<SelectorPage<Item> | undefined>
  readonly scopeKey: Ref<string>
  readonly readPage: (cursor: string) => Promise<SelectorPage<Item>>
}) {
  const continuationPages = shallowRef<SelectorPage<Item>[]>([])
  const isLoadingMore = ref(false)
  const loadMoreError = ref<unknown>(null)
  let generation = 0

  watch([input.scopeKey, input.firstPage], () => {
    generation += 1
    continuationPages.value = []
    isLoadingMore.value = false
    loadMoreError.value = null
  })

  const pages = computed(() => [
    ...(input.firstPage.value === undefined ? [] : [input.firstPage.value]),
    ...continuationPages.value
  ])

  const data = computed(() => {
    const values = new Map<string, Item>()

    for (const page of pages.value) {
      for (const item of [...page.items, ...page.included]) values.set(item.id, item)
    }

    return [...values.values()]
  })

  const pageInfo = computed<ScopeDirectoryPageInfo>(() => pages.value.at(-1)?.pageInfo ?? { hasNextPage: false })
  const hasMore = computed(() => pageInfo.value.hasNextPage)

  async function loadMore() {
    const current = pageInfo.value

    if (!current.hasNextPage || isLoadingMore.value) return
    const requestGeneration = generation
    const requestScope = input.scopeKey.value
    isLoadingMore.value = true
    loadMoreError.value = null

    try {
      const page = await input.readPage(current.endCursor)

      if (requestGeneration !== generation || requestScope !== input.scopeKey.value) return
      continuationPages.value = [...continuationPages.value, page]
    } catch (error) {
      if (requestGeneration === generation && requestScope === input.scopeKey.value) loadMoreError.value = error
    } finally {
      if (requestGeneration === generation && requestScope === input.scopeKey.value) isLoadingMore.value = false
    }
  }

  return { data, hasMore, isLoadingMore, loadMoreError, loadMore }
}
