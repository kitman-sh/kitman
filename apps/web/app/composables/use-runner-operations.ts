import type {
  DetectedHarnessId,
  Runner,
  RunnerCreate,
  RunnerActivityList,
  RunnerHarnessHoldClearResult,
  RunnerHarnessHoldList,
  RunnerList,
  RunnerTeamGrant,
  RunnerTeamGrantDeleteResult,
  RunnerRegistrationResult,
  RunnerRemoveResult,
  RunnerUpdateRequested,
  RunnerRescope,
  RunnerSettingsHistory,
  RunnerSettingsUpdate
} from '@kitman/core'
import type { Ref } from 'vue'
import { kitmanRequest } from '../utils/browser-request'

export function useRunnerOperationsQuery(workspaceId: Ref<string>, enabled?: Ref<boolean>) {
  const config = useRuntimeConfig()

  return useQuery<RunnerList>({
    queryKey: computed(() => runnerOperationsQueryKey(workspaceId.value)),
    enabled: useHydratedQueryEnabled(() => workspaceId.value.length > 0 && (enabled?.value ?? true)),
    queryFn: ({ signal }) =>
      kitmanRequest(
        'listRunners',
        createKitmanClient(config.public.kitmanApiBaseUrl).listRunners(workspaceId.value),
        signal
      ),
    retry: false,
    refetchInterval: 15_000,
    refetchIntervalInBackground: false
  })
}

export function useRunnerActivityQuery(workspaceId: Ref<string>) {
  const config = useRuntimeConfig()

  return useQuery<RunnerActivityList>({
    queryKey: computed(() => ['kitman', 'runners', 'activity', workspaceId.value]),
    enabled: useHydratedQueryEnabled(() => workspaceId.value.length > 0),
    queryFn: ({ signal }) =>
      kitmanRequest(
        'listRunnerActivity',
        createKitmanClient(config.public.kitmanApiBaseUrl).listRunnerActivity(workspaceId.value),
        signal
      ),
    retry: false,
    refetchInterval: 15_000,
    refetchIntervalInBackground: false
  })
}

export function useForegroundRunnersQuery(teamId: Ref<string>) {
  const config = useRuntimeConfig()

  return useQuery<RunnerList>({
    queryKey: computed(() => foregroundRunnersQueryKey(teamId.value)),
    enabled: useHydratedQueryEnabled(() => teamId.value.length > 0),
    queryFn: ({ signal }) =>
      kitmanRequest(
        'listForegroundRunners',
        createKitmanClient(config.public.kitmanApiBaseUrl).listForegroundRunners(teamId.value),
        signal
      )
  })
}

export function useRunnerSettingsHistoryQuery(runnerId: Ref<string>) {
  const config = useRuntimeConfig()

  return useQuery<RunnerSettingsHistory>({
    queryKey: computed(() => runnerSettingsHistoryQueryKey(runnerId.value)),
    enabled: useHydratedQueryEnabled(() => runnerId.value.length > 0),
    queryFn: ({ signal }) =>
      kitmanRequest(
        'listRunnerSettingsHistory',
        createKitmanClient(config.public.kitmanApiBaseUrl).listRunnerSettingsHistory(runnerId.value),
        signal
      ),
    retry: false
  })
}

export function useRunnerHarnessHoldsQuery(runnerId: Ref<string>) {
  const config = useRuntimeConfig()

  return useQuery<RunnerHarnessHoldList>({
    queryKey: computed(() => runnerHarnessHoldsQueryKey(runnerId.value)),
    enabled: useHydratedQueryEnabled(() => runnerId.value.length > 0),
    queryFn: ({ signal }) =>
      kitmanRequest(
        'listRunnerHarnessHolds',
        createKitmanClient(config.public.kitmanApiBaseUrl).listRunnerHarnessHolds(runnerId.value),
        signal
      ),
    retry: false,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false
  })
}

export function runnerHarnessHoldsQueryKey(runnerId: string) {
  return ['kitman', 'runners', 'harness-holds', runnerId] as const
}

export function runnerSettingsHistoryQueryKey(runnerId: string) {
  return ['kitman', 'runners', 'settings-history', runnerId] as const
}

export function runnerOperationsQueryKey(workspaceId: string) {
  return ['kitman', 'runners', 'operations', workspaceId] as const
}

export function foregroundRunnersQueryKey(teamId?: string) {
  return ['kitman', 'runners', 'foreground-candidates', ...(teamId === undefined ? [] : [teamId])] as const
}

export function useRunnerOperationsMutations(input: { readonly workspaceId: Ref<string> }) {
  const config = useRuntimeConfig()
  const queryClient = useQueryClient()

  async function invalidate() {
    await queryClient.invalidateQueries({ queryKey: runnerOperationsQueryKey(input.workspaceId.value) })
    await queryClient.invalidateQueries({ queryKey: foregroundRunnersQueryKey() })
  }

  return {
    register: useMutation<RunnerRegistrationResult, Error, RunnerCreate>({
      mutationFn: registration =>
        kitmanRequest(
          'registerRunner',
          createKitmanClient(config.public.kitmanApiBaseUrl).registerRunner(input.workspaceId.value, registration)
        ),
      onSuccess: invalidate
    }),
    rescope: useMutation<Runner, Error, { readonly runnerId: string; readonly input: RunnerRescope }>({
      mutationFn: ({ runnerId, input: scope }) =>
        kitmanRequest(
          'rescopeRunner',
          createKitmanClient(config.public.kitmanApiBaseUrl).rescopeRunner(runnerId, scope)
        ),
      onSuccess: invalidate
    }),
    rename: useMutation<Runner, Error, { readonly runnerId: string; readonly name: string }>({
      mutationFn: ({ runnerId, name }) =>
        kitmanRequest(
          'updateRunner',
          createKitmanClient(config.public.kitmanApiBaseUrl).updateRunner(runnerId, { name })
        ),
      onSuccess: invalidate
    }),
    setAutomaticUpdates: useMutation<Runner, Error, { readonly runnerId: string; readonly automaticUpdates: boolean }>({
      mutationFn: ({ runnerId, automaticUpdates }) =>
        kitmanRequest(
          'updateRunner',
          createKitmanClient(config.public.kitmanApiBaseUrl).updateRunner(runnerId, { automaticUpdates })
        ),
      onSuccess: invalidate
    }),
    requestUpdate: useMutation<RunnerUpdateRequested, Error, { readonly runnerId: string }>({
      mutationFn: ({ runnerId }) =>
        kitmanRequest(
          'requestRunnerUpdate',
          createKitmanClient(config.public.kitmanApiBaseUrl).requestRunnerUpdate(runnerId)
        )
    }),
    remove: useMutation<RunnerRemoveResult, Error, { readonly runnerId: string }>({
      mutationFn: ({ runnerId }) =>
        kitmanRequest('removeRunner', createKitmanClient(config.public.kitmanApiBaseUrl).removeRunner(runnerId)),
      onSuccess: invalidate
    }),
    setDefaultHarness: useMutation<Runner, Error, { readonly runnerId: string; readonly harness: DetectedHarnessId }>({
      mutationFn: ({ runnerId, harness }) =>
        kitmanRequest(
          'setRunnerDefaultHarness',
          createKitmanClient(config.public.kitmanApiBaseUrl).setRunnerDefaultHarness(runnerId, { harness })
        ),
      onSuccess: invalidate
    }),
    updateSettings: useMutation<Runner, Error, { readonly runnerId: string; readonly settings: RunnerSettingsUpdate }>({
      mutationFn: ({ runnerId, settings }) =>
        kitmanRequest(
          'updateRunnerSettings',
          createKitmanClient(config.public.kitmanApiBaseUrl).updateRunnerSettings(runnerId, settings)
        ),
      onSuccess: async (_runner, { runnerId }) => {
        await invalidate()
        await queryClient.invalidateQueries({ queryKey: runnerSettingsHistoryQueryKey(runnerId) })
      }
    }),
    addTeamGrant: useMutation<RunnerTeamGrant, Error, { readonly runnerId: string; readonly teamId: string }>({
      mutationFn: ({ runnerId, teamId }) =>
        kitmanRequest(
          'addRunnerTeamGrant',
          createKitmanClient(config.public.kitmanApiBaseUrl).addRunnerTeamGrant(runnerId, { teamId })
        ),
      onSuccess: invalidate
    }),
    clearHarnessHold: useMutation<
      RunnerHarnessHoldClearResult,
      Error,
      { readonly runnerId: string; readonly harness: string }
    >({
      mutationFn: ({ runnerId, harness }) =>
        kitmanRequest(
          'clearRunnerHarnessHold',
          createKitmanClient(config.public.kitmanApiBaseUrl).clearRunnerHarnessHold(runnerId, harness)
        ),
      onSuccess: (_cleared, { runnerId }) =>
        queryClient.invalidateQueries({ queryKey: runnerHarnessHoldsQueryKey(runnerId) })
    }),
    removeTeamGrant: useMutation<
      RunnerTeamGrantDeleteResult,
      Error,
      { readonly runnerId: string; readonly teamId: string }
    >({
      mutationFn: ({ runnerId, teamId }) =>
        kitmanRequest(
          'removeRunnerTeamGrant',
          createKitmanClient(config.public.kitmanApiBaseUrl).removeRunnerTeamGrant(runnerId, teamId)
        ),
      onSuccess: invalidate
    })
  }
}
