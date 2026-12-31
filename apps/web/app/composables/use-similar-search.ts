import type { SimilarInput, SimilarResult } from '@kitman/core'
import type { Ref } from 'vue'
import { browserFetchJson } from '../utils/browser-request'
import { hasSearchWords, mergeSimilarPages, normalizeSimilarQuery, similarPaletteKinds } from '../utils/similar'

const SimilarSearchPageSize = 24

type SimilarPageEntry = {
  readonly query: string
  readonly page: SimilarResult
}

export function similarSearchQueryKey(input: {
  readonly workspaceId: string
  readonly scopeTeamId?: string | undefined
  readonly query: string
}) {
  const scopeKey = input.scopeTeamId && input.scopeTeamId.length > 0 ? input.scopeTeamId : 'workspace'

  return ['kitman', 'similar-search', input.workspaceId, scopeKey, normalizeSimilarQuery(input.query)] as const
}

export function similarSearchRequest(input: {
  readonly query: string
  readonly scopeTeamId?: string | undefined
  readonly cursor?: string | undefined
}): SimilarInput {
  return {
    scope: input.scopeTeamId && input.scopeTeamId.length > 0 ? { teamId: input.scopeTeamId } : 'workspace',
    to: { text: normalizeSimilarQuery(input.query) },
    kinds: [...similarPaletteKinds],
    limit: SimilarSearchPageSize,
    ...(input.cursor === undefined ? undefined : { cursor: input.cursor })
  }
}

export function useSimilarSearchQuery(
  workspaceId: Ref<string>,
  scopeTeamId: Ref<string | undefined>,
  query: Ref<string>,
  enabled?: Ref<boolean>
) {
  const config = useRuntimeConfig()
  const debouncedQuery = refDebounced(query, 150)
  const pages = shallowRef<SimilarResult[]>([])
  const isFetchingNextPage = ref(false)
  const loadMoreError = shallowRef<Error>()
  const normalizedQuery = computed(() => normalizeSimilarQuery(debouncedQuery.value))
  const hasWords = computed(() => hasSearchWords(normalizedQuery.value))

  const queryKey = computed(() =>
    similarSearchQueryKey({
      workspaceId: workspaceId.value,
      scopeTeamId: scopeTeamId.value,
      query: normalizedQuery.value
    })
  )

  const firstPage = useQuery<SimilarPageEntry>({
    queryKey,
    enabled: useHydratedQueryEnabled(() => (enabled?.value ?? true) && workspaceId.value.length > 0 && hasWords.value),
    queryFn: async ({ signal }) => {
      const requestedQuery = normalizedQuery.value

      const page = await fetchSimilarPage(
        'similarSearch',
        config.public.kitmanApiBaseUrl,
        workspaceId.value,
        similarSearchRequest({ query: requestedQuery, scopeTeamId: scopeTeamId.value }),
        signal
      )

      return { query: requestedQuery, page }
    },
    retry: false
  })

  watch(
    queryKey,
    () => {
      pages.value = []
      isFetchingNextPage.value = false
      loadMoreError.value = undefined
    },
    { flush: 'sync' }
  )

  watch(
    firstPage.data,
    entry => {
      if (entry !== undefined && entry.query === normalizedQuery.value) pages.value = [entry.page]
    },
    { immediate: true }
  )

  const data = computed<SimilarResult | undefined>(() => {
    const currentQuery = normalizeSimilarQuery(query.value)

    if (!hasSearchWords(currentQuery) || firstPage.data.value?.query !== currentQuery) return undefined

    return mergeSimilarPages(pages.value)
  })

  const mode = computed(() => data.value?.mode)
  const hasNextPage = computed(() => data.value?.pageInfo.hasNextPage ?? false)

  async function fetchNextPage() {
    const latest = pages.value.at(-1)
    const cursor = latest?.pageInfo.hasNextPage ? latest.pageInfo.nextCursor : undefined

    if (cursor === undefined || isFetchingNextPage.value) return

    const requestedQuery = normalizedQuery.value
    const requestedWorkspaceId = workspaceId.value
    const requestedScopeTeamId = scopeTeamId.value
    const requestedKey = JSON.stringify(queryKey.value)

    isFetchingNextPage.value = true
    loadMoreError.value = undefined

    try {
      const page = await fetchSimilarPage(
        'similarSearchContinuation',
        config.public.kitmanApiBaseUrl,
        requestedWorkspaceId,
        similarSearchRequest({ query: requestedQuery, scopeTeamId: requestedScopeTeamId, cursor })
      )

      if (requestedKey !== JSON.stringify(queryKey.value)) return
      pages.value = [...pages.value, page]
    } catch (error) {
      if (requestedKey !== JSON.stringify(queryKey.value)) return
      loadMoreError.value = error instanceof Error ? error : new Error(String(error))
    } finally {
      if (requestedKey === JSON.stringify(queryKey.value)) isFetchingNextPage.value = false
    }
  }

  return {
    ...firstPage,
    data,
    mode,
    hasNextPage,
    isPending: computed(() => hasSearchWords(normalizeSimilarQuery(query.value)) && firstPage.isPending.value),
    isFetchingNextPage,
    loadMoreError,
    fetchNextPage
  }
}

function fetchSimilarPage(
  operation: string,
  baseUrl: string,
  workspaceId: string,
  request: SimilarInput,
  signal?: AbortSignal
) {
  return browserFetchJson<SimilarResult>(
    operation,
    kitmanApiUrl(baseUrl, `/v1/workspaces/${encodeURIComponent(workspaceId)}/similar`),
    {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
      ...(signal === undefined ? undefined : { signal })
    }
  )
}
