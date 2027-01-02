import type {
  DetectedHarnessId,
  QuotaView,
  Runner,
  RunnerCreate,
  RunnerActivityList,
  RunnerEmbedderStatusList,
  RunnerHarnessHoldClearResult,
  RunnerHarnessHoldList,
  RunnerList,
  RunnerTeamGrant,
  RunnerTeamGrantDeleteResult,
  RunnerRegistrationResult,
  RunnerRemoveResult,
  RunnerRoom,
  RunnerUpdateRequested,
  RunnerRescope,
  RunnerSettingsHistory,
  RunnerSettingsUpdate
} from '@kitman/core'
import type { Ref } from 'vue'
import { kitmanRequest } from '../utils/browser-request'

export function useRunnerOperationsQuery(workspaceId: Ref<string>, enabled?: Ref<boolean>) {
  const config = useRuntimeConfig()
  const live = useKitmanLive()
  const client = createKitmanClient(config.public.kitmanApiBaseUrl)

  return useQuery<RunnerList>({
    queryKey: computed(() => runnerOperationsQueryKey(workspaceId.value)),
    enabled: useHydratedQueryEnabled(() => workspaceId.value.length > 0 && (enabled?.value ?? true)),
    queryFn: ({ signal }) => kitmanRequest('listRunners', client.listRunners(workspaceId.value), signal),
    retry: false,
    refetchInterval: () => (live.isTransportReady.value ? 60_000 : 15_000),
    refetchIntervalInBackground: false
  })
}

export function useRunnerActivityQuery(workspaceId: Ref<string>) {
  const config = useRuntimeConfig()
  const live = useKitmanLive()
  const client = createKitmanClient(config.public.kitmanApiBaseUrl)

  return useQuery<RunnerActivityList>({
    queryKey: computed(() => ['kitman', 'runners', 'activity', workspaceId.value]),
    enabled: useHydratedQueryEnabled(() => workspaceId.value.length > 0),
    queryFn: ({ signal }) => kitmanRequest('listRunnerActivity', client.listRunnerActivity(workspaceId.value), signal),
    retry: false,
    refetchInterval: () => (live.isTransportReady.value ? 60_000 : 15_000),
    refetchIntervalInBackground: false
  })
}

export function useForegroundRunnersQuery(teamId: Ref<string>) {
  const config = useRuntimeConfig()
  const client = createKitmanClient(config.public.kitmanApiBaseUrl)

  return useQuery<RunnerList>({
    queryKey: computed(() => foregroundRunnersQueryKey(teamId.value)),
    enabled: useHydratedQueryEnabled(() => teamId.value.length > 0),
    queryFn: ({ signal }) => kitmanRequest('listForegroundRunners', client.listForegroundRunners(teamId.value), signal)
  })
}

export function useRunnerSettingsHistoryQuery(runnerId: Ref<string>) {
  const config = useRuntimeConfig()
  const client = createKitmanClient(config.public.kitmanApiBaseUrl)

  return useQuery<RunnerSettingsHistory>({
    queryKey: computed(() => runnerSettingsHistoryQueryKey(runnerId.value)),
    enabled: useHydratedQueryEnabled(() => runnerId.value.length > 0),
    queryFn: ({ signal }) =>
      kitmanRequest('listRunnerSettingsHistory', client.listRunnerSettingsHistory(runnerId.value), signal),
    retry: false
  })
}

export function useRunnerEmbeddersQuery(runnerId: Ref<string>) {
  const config = useRuntimeConfig()
  const client = createKitmanClient(config.public.kitmanApiBaseUrl)

  return useQuery<RunnerEmbedderStatusList>({
    queryKey: computed(() => runnerEmbeddersQueryKey(runnerId.value)),
    enabled: useHydratedQueryEnabled(() => runnerId.value.length > 0),
    queryFn: ({ signal }) => kitmanRequest('listRunnerEmbedders', client.listRunnerEmbedders(runnerId.value), signal),
    retry: false,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false
  })
}

export function runnerEmbeddersQueryKey(runnerId: string) {
  return ['kitman', 'runners', 'embedders', runnerId] as const
}

export function useRunnerHarnessHoldsQuery(runnerId: Ref<string>) {
  const config = useRuntimeConfig()
  const client = createKitmanClient(config.public.kitmanApiBaseUrl)

  return useQuery<RunnerHarnessHoldList>({
    queryKey: computed(() => runnerHarnessHoldsQueryKey(runnerId.value)),
    enabled: useHydratedQueryEnabled(() => runnerId.value.length > 0),
    queryFn: ({ signal }) =>
      kitmanRequest('listRunnerHarnessHolds', client.listRunnerHarnessHolds(runnerId.value), signal),
    retry: false,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false
  })
}

export function runnerHarnessHoldsQueryKey(runnerId: string) {
  return ['kitman', 'runners', 'harness-holds', runnerId] as const
}

export function useQuotaViewQuery(workspaceId: Ref<string>) {
  const config = useRuntimeConfig()
  const client = createKitmanClient(config.public.kitmanApiBaseUrl)

  return useQuery<QuotaView>({
    queryKey: computed(() => quotaViewQueryKey(workspaceId.value)),
    enabled: useHydratedQueryEnabled(() => workspaceId.value.length > 0),
    queryFn: ({ signal }) => kitmanRequest('viewQuota', client.viewQuota(workspaceId.value), signal),
    retry: false,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false
  })
}

export function quotaViewQueryKey(workspaceId: string) {
  return ['kitman', 'quota', workspaceId] as const
}

export function runnerSettingsHistoryQueryKey(runnerId: string) {
  return ['kitman', 'runners', 'settings-history', runnerId] as const
}

export function useRunnerRoomQuery(
  runnerId: Ref<string>,
  options: { readonly enabled?: Ref<boolean>; readonly days?: Ref<number> } = {}
) {
  const config = useRuntimeConfig()
  const client = createKitmanClient(config.public.kitmanApiBaseUrl)

  return useQuery<RunnerRoom>({
    queryKey: computed(() => runnerRoomQueryKey(runnerId.value, options.days?.value)),
    enabled: useHydratedQueryEnabled(() => runnerId.value.length > 0 && (options.enabled?.value ?? true)),
    queryFn: ({ signal }) => {
      const days = options.days?.value

      return kitmanRequest(
        'getRunnerRoom',
        client.getRunnerRoom(runnerId.value, days === undefined ? {} : { days }),
        signal
      )
    },
    retry: false,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false
  })
}

export function runnerRoomQueryKey(runnerId: string, days?: number) {
  return ['kitman', 'runners', 'room', runnerId, ...(days === undefined ? [] : [days])] as const
}

export function runnerOperationsQueryKey(workspaceId: string) {
  return ['kitman', 'runners', 'operations', workspaceId] as const
}

export function foregroundRunnersQueryKey(teamId?: string) {
  return ['kitman', 'runners', 'foreground-candidates', ...(teamId === undefined ? [] : [teamId])] as const
}

export function useRunnerOperationsMutations(input: { readonly workspaceId: Ref<string> }) {
  const config = useRuntimeConfig()
  const client = createKitmanClient(config.public.kitmanApiBaseUrl)
  const queryClient = useQueryClient()

  async function invalidate() {
    await queryClient.invalidateQueries({ queryKey: runnerOperationsQueryKey(input.workspaceId.value) })
    await queryClient.invalidateQueries({ queryKey: foregroundRunnersQueryKey() })
  }

  return {
    register: useMutation<RunnerRegistrationResult, Error, RunnerCreate>({
      mutationFn: registration =>
        kitmanRequest('registerRunner', client.registerRunner(input.workspaceId.value, registration)),
      onSuccess: invalidate
    }),
    rescope: useMutation<Runner, Error, { readonly runnerId: string; readonly input: RunnerRescope }>({
      mutationFn: ({ runnerId, input: scope }) => kitmanRequest('rescopeRunner', client.rescopeRunner(runnerId, scope)),
      onSuccess: invalidate
    }),
    rename: useMutation<Runner, Error, { readonly runnerId: string; readonly name: string }>({
      mutationFn: ({ runnerId, name }) => kitmanRequest('updateRunner', client.updateRunner(runnerId, { name })),
      onSuccess: invalidate
    }),
    setAutomaticUpdates: useMutation<Runner, Error, { readonly runnerId: string; readonly automaticUpdates: boolean }>({
      mutationFn: ({ runnerId, automaticUpdates }) =>
        kitmanRequest('updateRunner', client.updateRunner(runnerId, { automaticUpdates })),
      onSuccess: invalidate
    }),
    requestUpdate: useMutation<RunnerUpdateRequested, Error, { readonly runnerId: string }>({
      mutationFn: ({ runnerId }) => kitmanRequest('requestRunnerUpdate', client.requestRunnerUpdate(runnerId))
    }),
    remove: useMutation<RunnerRemoveResult, Error, { readonly runnerId: string }>({
      mutationFn: ({ runnerId }) => kitmanRequest('removeRunner', client.removeRunner(runnerId)),
      onSuccess: invalidate
    }),
    setDefaultHarness: useMutation<Runner, Error, { readonly runnerId: string; readonly harness: DetectedHarnessId }>({
      mutationFn: ({ runnerId, harness }) =>
        kitmanRequest('setRunnerDefaultHarness', client.setRunnerDefaultHarness(runnerId, { harness })),
      onSuccess: invalidate
    }),
    updateSettings: useMutation<Runner, Error, { readonly runnerId: string; readonly settings: RunnerSettingsUpdate }>({
      mutationFn: ({ runnerId, settings }) =>
        kitmanRequest('updateRunnerSettings', client.updateRunnerSettings(runnerId, settings)),
      onSuccess: async (_runner, { runnerId }) => {
        await invalidate()
        await queryClient.invalidateQueries({ queryKey: runnerSettingsHistoryQueryKey(runnerId) })
      }
    }),
    addTeamGrant: useMutation<RunnerTeamGrant, Error, { readonly runnerId: string; readonly teamId: string }>({
      mutationFn: ({ runnerId, teamId }) =>
        kitmanRequest('addRunnerTeamGrant', client.addRunnerTeamGrant(runnerId, { teamId })),
      onSuccess: invalidate
    }),
    clearHarnessHold: useMutation<
      RunnerHarnessHoldClearResult,
      Error,
      { readonly runnerId: string; readonly harness: string }
    >({
      mutationFn: ({ runnerId, harness }) =>
        kitmanRequest('clearRunnerHarnessHold', client.clearRunnerHarnessHold(runnerId, harness)),
      onSuccess: (_cleared, { runnerId }) =>
        queryClient.invalidateQueries({ queryKey: runnerHarnessHoldsQueryKey(runnerId) })
    }),
    removeTeamGrant: useMutation<
      RunnerTeamGrantDeleteResult,
      Error,
      { readonly runnerId: string; readonly teamId: string }
    >({
      mutationFn: ({ runnerId, teamId }) =>
        kitmanRequest('removeRunnerTeamGrant', client.removeRunnerTeamGrant(runnerId, teamId)),
      onSuccess: invalidate
    })
  }
}
