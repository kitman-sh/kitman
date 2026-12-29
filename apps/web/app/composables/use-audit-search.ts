import type { AuditEvent, AuditEventList, AuditEventListQuery } from '@kitman/core'
import type { Ref } from 'vue'
import { browserFetchJson } from '../utils/browser-request'

type AuditDateFilter = 'all' | '24h' | '7d' | '30d'

type AuditRiskFilter = 'all' | 'high' | 'medium' | 'low'

export interface AuditSearchValues {
  /** Only what the person did, or their own agent did for them, which is all a non-admin may list. */
  readonly mine?: boolean
  readonly entityType?: string
  readonly entityId?: string
  readonly action?: string
  readonly actorType?: string
  readonly actorId?: string
  readonly search?: string
  readonly target?: string
  readonly team?: string
  readonly task?: string
  readonly loop?: string
  readonly proposal?: string
  readonly risk?: AuditRiskFilter
}

export function mergeAuditSearchPages(pages: readonly AuditEventList[]): AuditEventList {
  const latest = pages.at(-1)

  if (latest === undefined) return { items: [], pageInfo: { limit: 100, hasNextPage: false } }
  const items = new Map<string, AuditEvent>()

  for (const page of pages) for (const event of page.items) items.set(event.id, event)

  return { items: [...items.values()], pageInfo: latest.pageInfo }
}

export function auditCreatedAfter(date: AuditDateFilter | undefined, now: number) {
  if (date === undefined || date === 'all') return undefined
  const daysByFilter = { '24h': 1, '7d': 7, '30d': 30 } as const
  const days = daysByFilter[date]

  return new Date(now - days * 24 * 60 * 60 * 1000).toISOString()
}

export function auditSearchRequest(
  values: AuditSearchValues,
  createdAfter?: string,
  cursor?: string
): AuditEventListQuery {
  return {
    ...(values.mine ? { mine: 'true' as const } : undefined),
    ...(values.entityType ? { entityType: values.entityType } : undefined),
    ...(values.entityId ? { entityId: values.entityId } : undefined),
    ...(values.action ? { action: values.action } : undefined),
    ...(values.actorType && values.actorType !== 'all' ? { actorType: values.actorType } : undefined),
    ...(values.actorId ? { actorId: values.actorId } : undefined),
    // Humanized search and target labels depend on the current user and cross-collection lookups.
    // Keep them client-side so a storage-only prefilter cannot discard a visible match.
    ...(values.team ? { team: values.team } : undefined),
    ...(values.task ? { task: values.task } : undefined),
    ...(values.loop ? { loop: values.loop } : undefined),
    ...(values.proposal ? { proposal: values.proposal } : undefined),
    ...(values.risk && values.risk !== 'all' ? { risk: values.risk } : undefined),
    ...(createdAfter === undefined ? undefined : { createdAfter }),
    ...(cursor === undefined ? undefined : { cursor }),
    limit: 100
  }
}

export interface AuditSearchQueryInput {
  readonly workspaceId: Ref<string>
  /** Undefined until the person's role is known, which the search waits for. */
  readonly mine: Ref<boolean | undefined>
  readonly entityType: Ref<string>
  readonly entityId: Ref<string>
  readonly action: Ref<string>
  readonly actorType: Ref<string>
  readonly actorId: Ref<string>
  readonly search?: Ref<string>
  readonly target?: Ref<string>
  readonly team?: Ref<string>
  readonly task?: Ref<string>
  readonly loop?: Ref<string>
  readonly proposal?: Ref<string>
  readonly risk?: Ref<AuditRiskFilter | undefined>
  readonly date?: Ref<AuditDateFilter | undefined>
}

export function useAuditSearchQuery(input: AuditSearchQueryInput) {
  const config = useRuntimeConfig()
  const pages = shallowRef<AuditEventList[]>([])
  const isFetchingNextPage = ref(false)
  const loadMoreError = shallowRef<Error>()
  const dateAnchor = ref(Date.now())

  watch(
    () => input.date?.value,
    () => {
      dateAnchor.value = Date.now()
    },
    { flush: 'sync' }
  )

  const values = computed<AuditSearchValues>(() => ({
    mine: input.mine.value ?? false,
    entityType: input.entityType.value,
    entityId: input.entityId.value,
    action: input.action.value,
    actorType: input.actorType.value,
    actorId: input.actorId.value,
    search: input.search?.value,
    target: input.target?.value,
    team: input.team?.value,
    task: input.task?.value,
    loop: input.loop?.value,
    proposal: input.proposal?.value,
    risk: input.risk?.value
  }))

  const createdAfter = computed(() => auditCreatedAfter(input.date?.value, dateAnchor.value))

  const queryKey = computed(() => [
    'kitman',
    'audit-events',
    input.workspaceId.value,
    values.value.mine ?? false,
    values.value.entityType ?? '',
    values.value.entityId ?? '',
    values.value.action ?? '',
    values.value.actorType ?? '',
    values.value.actorId ?? '',
    values.value.search ?? '',
    values.value.target ?? '',
    values.value.team ?? '',
    values.value.task ?? '',
    values.value.loop ?? '',
    values.value.proposal ?? '',
    values.value.risk ?? '',
    createdAfter.value ?? ''
  ])

  const query = useQuery<AuditEventList>({
    queryKey,
    queryFn: ({ signal }) =>
      fetchAuditSearchPage(
        config.public.kitmanApiBaseUrl,
        input.workspaceId.value,
        values.value,
        createdAfter.value,
        undefined,
        signal
      ),
    enabled: useHydratedQueryEnabled(
      () =>
        Boolean(input.workspaceId.value) &&
        input.mine.value !== undefined &&
        Boolean(input.entityType.value) === Boolean(input.entityId.value)
    ),
    retry: false
  })

  watch(
    () => query.data.value,
    page => {
      if (page !== undefined) pages.value = [page]
    },
    { immediate: true }
  )
  watch(queryKey, () => {
    pages.value = []
    loadMoreError.value = undefined
  })

  const merged = computed(() => (pages.value.length === 0 ? query.data.value : mergeAuditSearchPages(pages.value)))
  const data = computed(() => merged.value?.items)
  const pageInfo = computed(() => merged.value?.pageInfo)
  const hasNextPage = computed(() => pageInfo.value?.hasNextPage ?? false)

  async function fetchNextPage() {
    const cursor = pageInfo.value?.nextCursor

    if (isFetchingNextPage.value || !hasNextPage.value || cursor === undefined) return

    const requestKey = JSON.stringify(queryKey.value)
    const requestWorkspaceId = input.workspaceId.value
    const requestValues = values.value
    const requestCreatedAfter = createdAfter.value
    isFetchingNextPage.value = true
    loadMoreError.value = undefined

    try {
      const page = await fetchAuditSearchPage(
        config.public.kitmanApiBaseUrl,
        requestWorkspaceId,
        requestValues,
        requestCreatedAfter,
        cursor
      )

      if (requestKey === JSON.stringify(queryKey.value)) pages.value = [...pages.value, page]
    } catch (error) {
      loadMoreError.value = error instanceof Error ? error : new Error(String(error))
    } finally {
      isFetchingNextPage.value = false
    }
  }

  return {
    ...query,
    data,
    pageInfo,
    hasNextPage,
    fetchNextPage,
    isFetchingNextPage: readonly(isFetchingNextPage),
    loadMoreError: readonly(loadMoreError)
  }
}

async function fetchAuditSearchPage(
  baseUrl: string,
  workspaceId: string,
  values: AuditSearchValues,
  createdAfter?: string,
  cursor?: string,
  signal?: AbortSignal
) {
  return await browserFetchJson<AuditEventList>(
    'listAuditEvents',
    kitmanApiUrl(
      baseUrl,
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/audit-events`,
      auditSearchRequest(values, createdAfter, cursor)
    ),
    { credentials: 'include', ...(signal === undefined ? undefined : { signal }) }
  )
}
