import type { WorkspaceSetup } from '@kitman/core'
import type { Ref } from 'vue'
import { kitmanRequest } from '../utils/browser-request'
import { onboardingView } from '../utils/setup-steps'

export function useWorkspaceSetupQuery(workspaceId: Ref<string>) {
  const config = useRuntimeConfig()
  const live = useKitmanLive()
  const client = createKitmanClient(config.public.kitmanApiBaseUrl)

  return useQuery<WorkspaceSetup>({
    queryKey: computed(() => ['kitman', 'workspace-setup', workspaceId.value]),
    enabled: useHydratedQueryEnabled(() => workspaceId.value.length > 0),
    queryFn: ({ signal }) => kitmanRequest('getWorkspaceSetup', client.getWorkspaceSetup(workspaceId.value), signal),
    retry: false,
    refetchInterval: query => {
      const data = query.state.data

      if (data !== undefined && onboardingView(data).complete) return false

      return live.isTransportReady.value ? 60_000 : 15_000
    },
    refetchIntervalInBackground: false
  })
}
