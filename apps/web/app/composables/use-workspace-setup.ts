import type { WorkspaceSetup } from '@kitman/core'
import type { Ref } from 'vue'
import { kitmanRequest } from '../utils/browser-request'

export function useWorkspaceSetupQuery(workspaceId: Ref<string>) {
  const config = useRuntimeConfig()

  return useQuery<WorkspaceSetup>({
    queryKey: computed(() => ['kitman', 'workspace-setup', workspaceId.value]),
    enabled: useHydratedQueryEnabled(() => workspaceId.value.length > 0),
    queryFn: ({ signal }) =>
      kitmanRequest(
        'getWorkspaceSetup',
        createKitmanClient(config.public.kitmanApiBaseUrl).getWorkspaceSetup(workspaceId.value),
        signal
      ),
    retry: false,
    refetchInterval: 15_000,
    refetchIntervalInBackground: false
  })
}
