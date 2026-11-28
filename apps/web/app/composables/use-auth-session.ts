import type { Ref } from 'vue'
import { authSessionQueryOptions } from '../queries/kitman-query-options'

export function useAuthSessionQuery(workspaceId: Ref<string>) {
  const api = useKitmanQueryApi()

  return useQuery(
    computed(() => ({
      ...authSessionQueryOptions({ api, workspaceId: workspaceId.value || undefined }),
      enabled: true
    }))
  )
}
