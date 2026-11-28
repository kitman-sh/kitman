import type { GlobalSearchPage } from '@kitman/core'
import type { Ref } from 'vue'
import {
  buildGlobalSearchGroups,
  staticGlobalSearchCandidates,
  type GlobalSearchCandidate
} from '~~/shared/types/global-search'
import { browserFetchJson } from '../utils/browser-request'

const GlobalSearchPageSize = 24

export function normalizeGlobalSearchQuery(value: string) {
  return value.trim().replace(/\s+/g, ' ').toLocaleLowerCase()
}

export function globalSearchQueryKey(input: {
  readonly workspaceId: string
  readonly teamId: string
  readonly query: string
  readonly role: string
}) {
  return [
    'kitman',
    'global-search',
    input.workspaceId,
    input.teamId,
    normalizeGlobalSearchQuery(input.query),
    input.role
  ] as const
}

export function globalSearchRequest(query: string, cursor?: string) {
  return {
    query: normalizeGlobalSearchQuery(query),
    limit: GlobalSearchPageSize,
    ...(cursor === undefined ? undefined : { cursor })
  }
}

export function requireScopedGlobalSearchPage(
  page: GlobalSearchPage,
  expected: { readonly workspaceId: string; readonly teamId: string; readonly query: string }
) {
  if (page.scope.workspaceId !== expected.workspaceId || page.scope.teamId !== expected.teamId) {
    throw new Error('Global Search scope changed before the response arrived.')
  }

  if (page.query !== normalizeGlobalSearchQuery(expected.query)) {
    throw new Error('Global Search query changed before the response arrived.')
  }

  return page
}

export function mergeGlobalSearchPages(pages: readonly GlobalSearchPage[]): GlobalSearchPage | undefined {
  const latest = pages.at(-1)

  if (latest === undefined) return undefined
  const items = new Map<string, GlobalSearchPage['items'][number]>()

  for (const page of pages) for (const item of page.items) items.set(`${item.kind}:${item.id}`, item)

  return { ...latest, items: [...items.values()] }
}

export function useGlobalSearchQuery(
  workspaceId: Ref<string>,
  teamId: Ref<string>,
  authSession: ReturnType<typeof useAuthSessionQuery>,
  query: Ref<string>,
  enabled?: Ref<boolean>
) {
  const config = useRuntimeConfig()
  const debouncedQuery = refDebounced(query, 150)
  const pages = shallowRef<GlobalSearchPage[]>([])
  const isFetchingNextPage = ref(false)
  const loadMoreError = shallowRef<Error>()
  const role = computed(() => authSession.data.value?.workspaceRole ?? 'unknown')
  const normalizedQuery = computed(() => normalizeGlobalSearchQuery(debouncedQuery.value))

  const queryKey = computed(() =>
    globalSearchQueryKey({
      workspaceId: workspaceId.value,
      teamId: teamId.value,
      query: normalizedQuery.value,
      role: role.value
    })
  )

  const firstPage = useQuery<GlobalSearchPage>({
    queryKey,
    enabled: useHydratedQueryEnabled(
      () =>
        (enabled?.value ?? true) &&
        workspaceId.value.length > 0 &&
        teamId.value.length > 0 &&
        normalizedQuery.value.length > 0
    ),
    queryFn: async ({ signal }) => {
      const requested = {
        workspaceId: workspaceId.value,
        teamId: teamId.value,
        query: normalizedQuery.value
      }

      const page = await fetchGlobalSearchPage(
        'globalSearch',
        config.public.kitmanApiBaseUrl,
        requested.teamId,
        globalSearchRequest(requested.query),
        signal
      )

      return requireScopedGlobalSearchPage(page, requested)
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
    page => {
      if (page !== undefined) pages.value = [page]
    },
    { immediate: true }
  )

  const data = computed(() => mergeGlobalSearchPages(pages.value))
  const hasNextPage = computed(() => data.value?.pageInfo.hasNextPage ?? false)

  const dynamicCandidates = computed<readonly GlobalSearchCandidate[]>(() => {
    const currentQuery = normalizeGlobalSearchQuery(query.value)

    return currentQuery.length > 0 && data.value?.query === currentQuery ? data.value.items : []
  })

  const candidates = computed(() => [
    ...dynamicCandidates.value,
    ...staticGlobalSearchCandidates(role.value === 'admin' || role.value === 'owner')
  ])

  const groups = computed(() =>
    buildGlobalSearchGroups({
      candidates: candidates.value,
      query: query.value,
      me: authSession.data.value
    })
  )

  async function fetchNextPage() {
    const latest = pages.value.at(-1)
    const cursor = latest?.pageInfo.hasNextPage ? latest.pageInfo.nextCursor : undefined

    if (cursor === undefined || isFetchingNextPage.value) return

    const requested = {
      workspaceId: workspaceId.value,
      teamId: teamId.value,
      query: normalizedQuery.value
    }

    const requestedKey = JSON.stringify(queryKey.value)
    isFetchingNextPage.value = true
    loadMoreError.value = undefined

    try {
      const page = await fetchGlobalSearchPage(
        'globalSearchContinuation',
        config.public.kitmanApiBaseUrl,
        requested.teamId,
        globalSearchRequest(requested.query, cursor)
      )

      const scoped = requireScopedGlobalSearchPage(page, requested)

      if (requestedKey !== JSON.stringify(queryKey.value)) return
      pages.value = [...pages.value, scoped]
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
    groups,
    hasNextPage,
    isPending: computed(() => normalizedQuery.value.length > 0 && firstPage.isPending.value),
    isFetchingNextPage,
    loadMoreError,
    fetchNextPage
  }
}

function fetchGlobalSearchPage(
  operation: string,
  baseUrl: string,
  teamId: string,
  request: ReturnType<typeof globalSearchRequest>,
  signal?: AbortSignal
) {
  return browserFetchJson<GlobalSearchPage>(
    operation,
    kitmanApiUrl(baseUrl, `/v1/teams/${encodeURIComponent(teamId)}/global-search`, request),
    { credentials: 'include', ...(signal === undefined ? undefined : { signal }) }
  )
}
