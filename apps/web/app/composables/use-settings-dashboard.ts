import type {
  ForgeConnection,
  ForgeTokenConnect,
  TeamDeliverySettings,
  TeamDeliverySettingsUpdate,
  RepoBinding,
  RepoBindingCreate,
  WorkDomain,
  Workspace,
  WorkspaceModelRouting,
  WorkspaceUpdate
} from '@kitman/core'
import type { Ref } from 'vue'
import { isWorkspaceAdmin } from '~~/shared/types/settings'
import { browserFetchJson, kitmanRequest } from '../utils/browser-request'
import type { ProfileUpdate } from '../utils/profile-settings'

export function useRepoBindingsQuery(workspaceId: Ref<string>) {
  const config = useRuntimeConfig()

  return useQuery<readonly RepoBinding[]>({
    queryKey: computed(() => ['kitman', 'settings', 'repo-bindings', workspaceId.value]),
    enabled: useHydratedQueryEnabled(() => workspaceId.value.length > 0),
    queryFn: async ({ signal }) => {
      const list = await kitmanRequest(
        'listRepoBindings',
        createKitmanClient(config.public.kitmanApiBaseUrl).listRepoBindings(workspaceId.value),
        signal
      )

      return list.items
    },
    retry: false
  })
}

export function useForgeConnectionsQuery(workspaceId: Ref<string>) {
  const config = useRuntimeConfig()

  return useQuery<readonly ForgeConnection[]>({
    queryKey: computed(() => ['kitman', 'settings', 'forge-connections', workspaceId.value]),
    enabled: useHydratedQueryEnabled(() => workspaceId.value.length > 0),
    queryFn: async ({ signal }) => {
      const response = await browserFetchJson<{ items: ForgeConnection[] }>(
        'listForgeConnections',
        `${config.public.kitmanApiBaseUrl}/v1/workspaces/${workspaceId.value}/forge-connections`,
        { credentials: 'include', signal }
      )

      return response.items
    },
    retry: false
  })
}

export type WorkspaceMember = {
  readonly id: string
  readonly role: string
  readonly user: { readonly id: string; readonly name: string; readonly email: string }
}

const workspaceMembersPageSize = 100

export function useWorkspaceMembersQuery(workspaceId: Ref<string>) {
  const config = useRuntimeConfig()

  return useQuery<readonly WorkspaceMember[]>({
    queryKey: computed(() => ['kitman', 'settings', 'members', workspaceId.value]),
    enabled: useHydratedQueryEnabled(() => workspaceId.value.length > 0),
    queryFn: async ({ signal }) => {
      const members: WorkspaceMember[] = []

      for (;;) {
        const query = new URLSearchParams({
          organizationId: workspaceId.value,
          limit: String(workspaceMembersPageSize),
          offset: String(members.length),
          sortBy: 'createdAt',
          sortDirection: 'asc'
        })

        const page = await browserFetchJson<{ members: WorkspaceMember[]; total: number }>(
          'listWorkspaceMembers',
          `${config.public.kitmanApiBaseUrl}/v1/auth/organization/list-members?${query}`,
          { credentials: 'include', signal }
        )

        members.push(...page.members)

        if (page.members.length === 0 || members.length >= page.total) return members
      }
    },
    retry: false
  })
}

export function useWorkspaceSettingsQuery(workspaceId: Ref<string>) {
  const config = useRuntimeConfig()

  return useQuery<Workspace>({
    queryKey: computed(() => ['kitman', 'settings', 'workspace', workspaceId.value]),
    enabled: useHydratedQueryEnabled(() => workspaceId.value.length > 0),
    queryFn: ({ signal }) =>
      browserFetchJson<Workspace>(
        'getWorkspaceSettings',
        `${config.public.kitmanApiBaseUrl}/v1/workspaces/${encodeURIComponent(workspaceId.value)}`,
        { credentials: 'include', signal }
      ),
    retry: false
  })
}

export function useWorkspaceModelRoutingQuery(workspaceId: Ref<string>, domain?: Ref<WorkDomain | undefined>) {
  const config = useRuntimeConfig()

  return useQuery<WorkspaceModelRouting>({
    queryKey: computed(() => ['kitman', 'settings', 'model-routing', workspaceId.value, domain?.value ?? 'all']),
    enabled: useHydratedQueryEnabled(() => workspaceId.value.length > 0),
    queryFn: ({ signal }) =>
      kitmanRequest(
        'getWorkspaceModelRouting',
        createKitmanClient(config.public.kitmanApiBaseUrl).getWorkspaceModelRouting(
          workspaceId.value,
          domain?.value === undefined ? undefined : { domain: domain.value }
        ),
        signal
      ),
    retry: false
  })
}

export function useTeamDeliverySettingsQuery(teamId: Ref<string>) {
  const config = useRuntimeConfig()

  return useQuery<TeamDeliverySettings>({
    queryKey: computed(() => ['kitman', 'settings', 'team-delivery', teamId.value]),
    enabled: useHydratedQueryEnabled(() => teamId.value.length > 0),
    queryFn: ({ signal }) =>
      kitmanRequest(
        'getTeamDeliverySettings',
        createKitmanClient(config.public.kitmanApiBaseUrl).getTeamDeliverySettings(teamId.value),
        signal
      ),
    retry: false
  })
}

export function useSettingsAdminEnabled(authSession: ReturnType<typeof useAuthSessionQuery>) {
  return computed(() => isWorkspaceAdmin(authSession.data.value))
}

export type SettingsMemberInvite = { readonly email: string; readonly role: 'member' | 'admin' }

export function useProfileMutation() {
  const config = useRuntimeConfig()
  const queryClient = useQueryClient()

  return useMutation<unknown, Error, ProfileUpdate>({
    mutationFn: async input =>
      await browserFetchJson('updateSettingsProfile', `${config.public.kitmanApiBaseUrl}/v1/auth/update-user`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input)
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['kitman', 'auth-session'] })
    }
  })
}

export function useWorkspaceUpdateMutation(workspaceId: Ref<string>) {
  const config = useRuntimeConfig()
  const queryClient = useQueryClient()

  return useMutation<Workspace, Error, WorkspaceUpdate>({
    mutationFn: input =>
      kitmanRequest(
        'updateWorkspace',
        createKitmanClient(config.public.kitmanApiBaseUrl).updateWorkspace(workspaceId.value, input)
      ),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['kitman', 'scope-directory', 'workspaces'] }),
        queryClient.invalidateQueries({ queryKey: ['kitman', 'settings', 'workspace', workspaceId.value] }),
        queryClient.invalidateQueries({ queryKey: ['kitman', 'settings', 'model-routing', workspaceId.value] }),
        // Each Runner shows the release channel it follows.
        queryClient.invalidateQueries({ queryKey: ['kitman', 'runners', 'operations', workspaceId.value] })
      ])
    }
  })
}

export function useSettingsMutations(context: { readonly workspaceId: Ref<string> }) {
  const config = useRuntimeConfig()
  const queryClient = useQueryClient()

  return {
    forgeConnect: useMutation<ForgeConnection, Error, ForgeTokenConnect>({
      mutationFn: async input =>
        await browserFetchJson(
          'connectForgeWithToken',
          `${config.public.kitmanApiBaseUrl}/v1/workspaces/${context.workspaceId.value}/forge-connections/token`,
          {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(input)
          }
        ),
      onSuccess: async () =>
        await queryClient.invalidateQueries({
          queryKey: ['kitman', 'settings', 'forge-connections', context.workspaceId.value]
        })
    }),
    forgeTest: useMutation<ForgeConnection, Error, string>({
      mutationFn: async connectionId =>
        await browserFetchJson(
          'testForge',
          `${config.public.kitmanApiBaseUrl}/v1/workspaces/${context.workspaceId.value}/forge-connections/${connectionId}/test`,
          { method: 'POST', credentials: 'include' }
        ),
      onSuccess: async () =>
        await queryClient.invalidateQueries({
          queryKey: ['kitman', 'settings', 'forge-connections', context.workspaceId.value]
        })
    }),
    forgeDisconnect: useMutation<ForgeConnection, Error, string>({
      mutationFn: async connectionId =>
        await browserFetchJson(
          'disconnectForge',
          `${config.public.kitmanApiBaseUrl}/v1/workspaces/${context.workspaceId.value}/forge-connections/${connectionId}`,
          { method: 'DELETE', credentials: 'include' }
        ),
      onSuccess: async () =>
        await queryClient.invalidateQueries({
          queryKey: ['kitman', 'settings', 'forge-connections', context.workspaceId.value]
        })
    }),
    workspace: useWorkspaceUpdateMutation(context.workspaceId),
    inviteMember: useMutation<unknown, Error, SettingsMemberInvite>({
      mutationFn: async input =>
        await browserFetchJson(
          'inviteWorkspaceMember',
          `${config.public.kitmanApiBaseUrl}/v1/auth/organization/invite-member`,
          {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...input, organizationId: context.workspaceId.value })
          }
        ),
      onSuccess: async () =>
        await queryClient.invalidateQueries({
          queryKey: ['kitman', 'settings', 'members', context.workspaceId.value]
        })
    }),
    connection: useMutation<RepoBinding, Error, RepoBindingCreate>({
      mutationFn: input =>
        kitmanRequest(
          'createRepoBinding',
          createKitmanClient(config.public.kitmanApiBaseUrl).createRepoBinding(context.workspaceId.value, input)
        ),
      onSuccess: async () => {
        await queryClient.invalidateQueries({
          queryKey: ['kitman', 'settings', 'repo-bindings', context.workspaceId.value]
        })
      }
    }),
    teamDelivery: useMutation<TeamDeliverySettings, Error, { teamId: string; update: TeamDeliverySettingsUpdate }>({
      mutationFn: ({ teamId, update }) =>
        kitmanRequest(
          'updateTeamDeliverySettings',
          createKitmanClient(config.public.kitmanApiBaseUrl).updateTeamDeliverySettings(teamId, update)
        ),
      onSettled: async (_settings, _error, { teamId }) =>
        await queryClient.invalidateQueries({ queryKey: ['kitman', 'settings', 'team-delivery', teamId] })
    })
  }
}
