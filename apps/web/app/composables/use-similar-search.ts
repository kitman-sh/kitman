import type { SimilarClickInput, SimilarClickResult, SimilarInput, SimilarItem, SimilarResult } from '@kitman/core'
import { onScopeDispose, type Ref } from 'vue'
import { browserFetchJson } from '../utils/browser-request'
import { hasSearchWords, mergeSimilarPages, normalizeSimilarQuery, similarPaletteKinds } from '../utils/similar'

const SimilarSearchPageSize = 24

const scopeKeyOf = (scopeTeamId: string | undefined) =>
  scopeTeamId && scopeTeamId.length > 0 ? scopeTeamId : 'workspace'

type SimilarPageEntry = {
  readonly workspaceId: string
  readonly scopeTeamId: string
  readonly query: string
  readonly page: SimilarResult
}

export function similarSearchQueryKey(input: {
  readonly workspaceId: string
  readonly scopeTeamId?: string | undefined
  readonly query: string
}) {
  return [
    'kitman',
    'similar-search',
    input.workspaceId,
    scopeKeyOf(input.scopeTeamId),
    normalizeSimilarQuery(input.query)
  ] as const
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
    callSite: 'search',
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
  let requestGeneration = 0
  let nextPageController: AbortController | undefined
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
      const requestedWorkspaceId = workspaceId.value
      const requestedScopeTeamId = scopeTeamId.value
      const requestedScopeKey = scopeKeyOf(requestedScopeTeamId)
      const requestedQuery = normalizedQuery.value

      const page = await fetchSimilarPage(
        'similarSearch',
        config.public.kitmanApiBaseUrl,
        requestedWorkspaceId,
        similarSearchRequest({ query: requestedQuery, scopeTeamId: requestedScopeTeamId }),
        signal
      )

      return { workspaceId: requestedWorkspaceId, scopeTeamId: requestedScopeKey, query: requestedQuery, page }
    },
    retry: false
  })

  const cancelPendingNextPage = () => {
    requestGeneration += 1
    nextPageController?.abort()
    nextPageController = undefined
  }

  watch(
    queryKey,
    () => {
      cancelPendingNextPage()
      pages.value = []
      isFetchingNextPage.value = false
      loadMoreError.value = undefined
    },
    { flush: 'sync' }
  )

  onScopeDispose(cancelPendingNextPage)

  watch(
    firstPage.data,
    entry => {
      if (
        entry !== undefined &&
        entry.workspaceId === workspaceId.value &&
        entry.scopeTeamId === scopeKeyOf(scopeTeamId.value) &&
        entry.query === normalizedQuery.value
      )
        pages.value = [entry.page]
    },
    { immediate: true }
  )

  const data = computed<SimilarResult | undefined>(() => {
    const currentQuery = normalizeSimilarQuery(query.value)
    const entry = firstPage.data.value

    if (
      !hasSearchWords(currentQuery) ||
      entry === undefined ||
      entry.workspaceId !== workspaceId.value ||
      entry.scopeTeamId !== scopeKeyOf(scopeTeamId.value) ||
      entry.query !== currentQuery
    )
      return undefined

    return mergeSimilarPages(pages.value)
  })

  const mode = computed(() => data.value?.mode)
  const hasNextPage = computed(() => data.value?.pageInfo.hasNextPage ?? false)

  const impressionByRef = computed<ReadonlyMap<string, string>>(() => {
    const map = new Map<string, string>()

    for (const page of pages.value) {
      if (page.impressionId === undefined) continue

      for (const item of page.items) {
        const key = `${item.kind}:${item.id}`

        if (!map.has(key)) map.set(key, page.impressionId)
      }
    }

    return map
  })

  function recordClick(item: SimilarItem) {
    const requestedWorkspaceId = workspaceId.value
    const impressionId = impressionByRef.value.get(`${item.kind}:${item.id}`)

    if (requestedWorkspaceId.length === 0 || impressionId === undefined) return

    const payload: SimilarClickInput = {
      impressionId,
      ref: { kind: item.kind, id: item.id },
      rank: item.rank
    }

    void browserFetchJson<SimilarClickResult>(
      'recordSimilarClick',
      kitmanApiUrl(
        config.public.kitmanApiBaseUrl,
        `/v1/workspaces/${encodeURIComponent(requestedWorkspaceId)}/similar/clicks`
      ),
      {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      }
    ).catch(() => undefined)
  }

  async function fetchNextPage() {
    const latest = pages.value.at(-1)
    const cursor = latest?.pageInfo.hasNextPage ? latest.pageInfo.nextCursor : undefined

    if (cursor === undefined || isFetchingNextPage.value) return

    const requestedQuery = normalizedQuery.value
    const requestedWorkspaceId = workspaceId.value
    const requestedScopeTeamId = scopeTeamId.value
    const generation = requestGeneration
    const controller = new AbortController()

    nextPageController = controller
    isFetchingNextPage.value = true
    loadMoreError.value = undefined

    try {
      const page = await fetchSimilarPage(
        'similarSearchContinuation',
        config.public.kitmanApiBaseUrl,
        requestedWorkspaceId,
        similarSearchRequest({ query: requestedQuery, scopeTeamId: requestedScopeTeamId, cursor }),
        controller.signal
      )

      if (generation !== requestGeneration) return
      pages.value = [...pages.value, page]
    } catch (error) {
      if (generation !== requestGeneration || controller.signal.aborted) return
      loadMoreError.value = error instanceof Error ? error : new Error(String(error))
    } finally {
      if (generation === requestGeneration) {
        if (nextPageController === controller) nextPageController = undefined
        isFetchingNextPage.value = false
      }
    }
  }

  return {
    ...firstPage,
    data,
    mode,
    hasNextPage,
    isPending: computed(
      () =>
        (enabled?.value ?? true) &&
        workspaceId.value.length > 0 &&
        hasSearchWords(normalizeSimilarQuery(query.value)) &&
        firstPage.isPending.value
    ),
    isFetchingNextPage,
    loadMoreError,
    fetchNextPage,
    recordClick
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
