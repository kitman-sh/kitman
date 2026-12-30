import type { NetworkHostList } from '@kitman/core'
import { browserFetchJson } from '~/utils/browser-request'

export const runNetworkHostsKey = (runId: string) => ['kitman', 'run', runId, 'network-hosts']

/** The hosts people allowed for this Run alone; they stay listed once it settles. */
export function useRunNetworkHosts(run: () => { readonly workspaceId: string; readonly runId: string }) {
  const config = useRuntimeConfig()

  return useQuery<NetworkHostList>({
    queryKey: computed(() => runNetworkHostsKey(run().runId)),
    enabled: useHydratedQueryEnabled(() => run().runId.length > 0),
    queryFn: ({ signal }) => {
      const { workspaceId, runId } = run()

      return browserFetchJson<NetworkHostList>(
        'listNetworkHosts',
        `${config.public.kitmanApiBaseUrl}/v1/workspaces/${encodeURIComponent(workspaceId)}/network-hosts?${new URLSearchParams({ runId })}`,
        { credentials: 'include', signal }
      )
    }
  })
}
