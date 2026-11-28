type DehydratedQueryState = {
  readonly data?: unknown
  readonly dataUpdatedAt?: number
  readonly dataUpdateCount?: number
  readonly error?: unknown
  readonly errorUpdatedAt?: number
  readonly errorUpdateCount?: number
  readonly fetchFailureCount?: number
  readonly fetchFailureReason?: unknown
  readonly fetchStatus?: string
  readonly status?: unknown
}

export type DehydratedQuery = {
  readonly queryKey: readonly unknown[]
  readonly queryHash?: string
  readonly state?: DehydratedQueryState
}

export type DehydratedState = {
  readonly queries: readonly DehydratedQuery[]
  readonly mutations?: readonly object[]
}

export const appShellPayloadMaximumBytes = 256 * 1024

export const routePrimaryPayloadMaximumBytes = 512 * 1024

export function filterDehydratedQueries(
  state: DehydratedState,
  predicate: (query: DehydratedQuery) => boolean
): DehydratedState {
  return {
    ...state,
    queries: state.queries.filter(predicate)
  }
}

export function utf8ByteLength<ValueType>(value: ValueType) {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}

export function withinPayloadBound<ValueType>(value: ValueType, maximumBytes: number) {
  return utf8ByteLength(value) <= maximumBytes
}

export function isAppShellQuery(query: DehydratedQuery) {
  return query.queryKey[1] === 'auth-session' || query.queryKey[1] === 'scope-directory'
}

export function isRoutePrimaryQuery(query: DehydratedQuery) {
  return (
    (query.queryKey[1] === 'dashboard' && query.queryKey[2] === 'overview') ||
    (query.queryKey[1] === 'tasks' && query.queryKey[3] === 'detail')
  )
}

export type BoundedDehydratedState = {
  readonly state: DehydratedState
  readonly appShellBytes: number
  readonly routePrimaryBytes: number
  readonly appShellExceeded: boolean
  readonly routePrimaryExceeded: boolean
}

export function applyQueryPayloadBounds(
  state: DehydratedState,
  bounds: {
    readonly appShellMaximumBytes?: number
    readonly routePrimaryMaximumBytes?: number
  } = {}
): BoundedDehydratedState {
  const appShellState = filterDehydratedQueries(state, isAppShellQuery)
  const routePrimaryState = filterDehydratedQueries(state, isRoutePrimaryQuery)
  const appShellBytes = utf8ByteLength(appShellState)
  const routePrimaryBytes = utf8ByteLength(routePrimaryState)

  const appShellExceeded = !withinPayloadBound(
    appShellState,
    bounds.appShellMaximumBytes ?? appShellPayloadMaximumBytes
  )

  const routePrimaryExceeded = !withinPayloadBound(
    routePrimaryState,
    bounds.routePrimaryMaximumBytes ?? routePrimaryPayloadMaximumBytes
  )

  let boundedState = state

  if (appShellExceeded) boundedState = filterDehydratedQueries(boundedState, query => !isAppShellQuery(query))

  if (routePrimaryExceeded) boundedState = filterDehydratedQueries(boundedState, query => !isRoutePrimaryQuery(query))

  return { state: boundedState, appShellBytes, routePrimaryBytes, appShellExceeded, routePrimaryExceeded }
}

export function prepareQueryClientForSsr(
  queryClient: { readonly getQueryCache: () => { readonly getAll: () => readonly SsrQuery[] } },
  bounds: {
    readonly appShellMaximumBytes?: number
    readonly routePrimaryMaximumBytes?: number
  } = {}
) {
  const result = applyQueryPayloadBounds(dehydrateQueryClient(queryClient), bounds)

  if (!result.appShellExceeded && !result.routePrimaryExceeded) return result

  for (const query of queryClient.getQueryCache().getAll()) {
    const shouldRenderPending =
      (result.appShellExceeded && isAppShellQuery(query)) || (result.routePrimaryExceeded && isRoutePrimaryQuery(query))

    if (!shouldRenderPending) continue

    query.setState({
      ...query.state,
      data: undefined,
      dataUpdatedAt: 0,
      dataUpdateCount: 0,
      error: null,
      errorUpdatedAt: 0,
      errorUpdateCount: 0,
      fetchFailureCount: 0,
      fetchFailureReason: null,
      fetchStatus: 'idle',
      status: 'pending'
    })
  }

  return result
}

export type SsrQueryState = DehydratedQueryState

type SsrQuery = {
  readonly queryKey: readonly unknown[]
  readonly queryHash: string
  readonly state: SsrQueryState
  setState(state: SsrQueryState): void
}

function dehydrateQueryClient(queryClient: {
  readonly getQueryCache: () => { readonly getAll: () => readonly SsrQuery[] }
}): DehydratedState {
  return {
    mutations: [],
    queries: queryClient
      .getQueryCache()
      .getAll()
      .filter(query => query.state.status === 'success')
      .map(query => ({
        dehydratedAt: Date.now(),
        queryHash: query.queryHash,
        queryKey: query.queryKey,
        state: query.state
      }))
  }
}
