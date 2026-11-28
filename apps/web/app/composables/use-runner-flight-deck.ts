import { guard } from '@kitman/core/schema'
import type { RunnerFlightDeck, RunnerFlightDeckInput, RunnerFlightDeckLiveSnapshot } from '@kitman/core'
import { RunnerFlightDeckLiveSnapshot as RunnerFlightDeckLiveSnapshotSchema } from '@kitman/core/browser'
import type { Ref } from 'vue'
import { kitmanRequest } from '../utils/browser-request'

const RunnerFlightDeckLiveSnapshotValidator = guard(RunnerFlightDeckLiveSnapshotSchema)

export function useRunnerFlightDeckQuery(
  workspaceId: Ref<string>,
  runIds: Ref<readonly string[]> = ref<readonly string[]>([]),
  enabled?: Ref<boolean>
) {
  const config = useRuntimeConfig()

  return useQuery<RunnerFlightDeck>({
    queryKey: computed(() => ['kitman', 'runners', 'flight-deck', workspaceId.value, [...runIds.value]]),
    enabled: useHydratedQueryEnabled(() => workspaceId.value.length > 0 && (enabled?.value ?? true)),
    queryFn: ({ signal }) => {
      const input: RunnerFlightDeckInput = {
        ...(runIds.value.length === 0 ? undefined : { runIds: [...runIds.value] }),
        limitPerRunnerRun: 20
      }

      return kitmanRequest(
        'getRunnerFlightDeck',
        createKitmanClient(config.public.kitmanApiBaseUrl).getRunnerFlightDeck(workspaceId.value, input),
        signal
      )
    },
    retry: false,
    refetchInterval: 15_000,
    refetchIntervalInBackground: false
  })
}

export function runnerFlightDeckLiveSnapshotPath(workspaceId: string) {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/runners/flight-deck/live-snapshot`
}

export function parseRunnerFlightDeckLiveSnapshot<InputType>(
  input: InputType,
  expected: {
    readonly workspaceId: string
    readonly runIds: readonly string[]
    readonly limitPerRunnerRun: number
    readonly lowerBound: string
  }
): RunnerFlightDeckLiveSnapshot | null {
  if (!RunnerFlightDeckLiveSnapshotValidator(input)) return null

  const snapshot = input
  const { data, snapshot: metadata } = snapshot

  if (
    data.coverage.isComplete === data.coverage.hasMore ||
    data.coverage.returnedRunners !== data.runners.length ||
    metadata.lowerBound !== expected.lowerBound ||
    metadata.isComplete !== data.coverage.isComplete ||
    metadata.scope.workspaceId !== expected.workspaceId ||
    metadata.input.limitPerRunnerRun !== expected.limitPerRunnerRun ||
    JSON.stringify(metadata.input.runIds) !== JSON.stringify(expected.runIds)
  )
    return null

  return snapshot
}

export async function fetchRunnerFlightDeckLiveSnapshot(input: {
  readonly baseUrl: string
  readonly workspaceId: string
  readonly runIds: readonly string[]
  readonly limitPerRunnerRun: number
  readonly lowerBound: string
}): Promise<RunnerFlightDeckLiveSnapshot> {
  const response = await fetch(
    new URL(
      runnerFlightDeckLiveSnapshotPath(input.workspaceId),
      input.baseUrl.endsWith('/') ? input.baseUrl : `${input.baseUrl}/`
    ),
    {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        runIds: [...input.runIds],
        limitPerRunnerRun: input.limitPerRunnerRun,
        consistency: 'lower_bound',
        workspaceCursor: input.lowerBound
      })
    }
  )

  if (!response.ok) throw new Error(`Runner Flight Deck lower-bound snapshot failed with HTTP ${response.status}.`)
  const snapshot = parseRunnerFlightDeckLiveSnapshot(await response.json(), input)

  if (snapshot === null) throw new Error('Runner Flight Deck lower-bound snapshot did not satisfy its strict contract.')

  return snapshot
}
