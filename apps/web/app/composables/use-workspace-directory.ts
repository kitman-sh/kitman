import type { Ref } from 'vue'
import { workspaceDirectoryQueryOptions } from '../queries/kitman-query-options'
import { usePaginatedScopeDirectory } from './use-paginated-scope-directory'

export function useWorkspaceDirectoryQuery(includeIds?: Ref<readonly string[]>, enabled?: Ref<boolean>) {
  const api = useKitmanQueryApi()
  const options = computed(() => workspaceDirectoryQueryOptions({ api, includeIds: includeIds?.value }))
  const query = useQuery(computed(() => ({ ...options.value, enabled: enabled?.value ?? true })))

  const pagination = usePaginatedScopeDirectory({
    firstPage: query.data,
    scopeKey: computed(() => options.value.queryKey.join('\u0000')),
    readPage: cursor => api.listWorkspaceSelectorPage({ limit: 50, cursor }, undefined)
  })

  return { ...query, ...pagination }
}
