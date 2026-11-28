import type { Ref } from 'vue'
import { teamDirectoryQueryOptions } from '../queries/kitman-query-options'
import { usePaginatedScopeDirectory } from './use-paginated-scope-directory'

export function useTeamDirectoryQuery(
  workspaceId: Ref<string>,
  enabled?: Ref<boolean>,
  includeIds?: Ref<readonly string[]>
) {
  const api = useKitmanQueryApi()

  const options = computed(() =>
    teamDirectoryQueryOptions({ api, workspaceId: workspaceId.value, includeIds: includeIds?.value })
  )

  const query = useQuery(
    computed(() => ({
      ...options.value,
      enabled: workspaceId.value.length > 0 && (enabled?.value ?? true)
    }))
  )

  const pagination = usePaginatedScopeDirectory({
    firstPage: query.data,
    scopeKey: computed(() => options.value.queryKey.join('\u0000')),
    readPage: cursor => api.listTeamSelectorPage({ workspaceId: workspaceId.value, limit: 50, cursor }, undefined)
  })

  return { ...query, ...pagination }
}
