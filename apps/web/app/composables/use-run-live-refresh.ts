import type { ManagedLiveSubscription } from '@kitman/live'
import type { Ref } from 'vue'
import { isRunLiveChange, isRunnerEligibilityChange, runLiveScope } from '~/utils/run-timeline'

type RunLiveEvent = Parameters<typeof isRunLiveChange>[0]

/** A subscription starts at the head, so `attached` reads what changed before it. */
export function useRunScopeLive(input: {
  readonly workspaceId: Ref<string>
  readonly teamId: Ref<string | undefined>
  readonly changed: (event: RunLiveEvent) => boolean
  readonly refresh: (events: readonly RunLiveEvent[]) => void
  readonly attached?: () => void
}) {
  const live = useKitmanLive()

  watchEffect(() => {
    if (input.workspaceId.value) void live.connect({ workspaceId: input.workspaceId.value }).catch(() => undefined)
  })

  watchEffect(onCleanup => {
    if (!live.isTransportReady.value || !input.workspaceId.value) return
    const workspaceId = input.workspaceId.value
    const teamId = input.teamId.value
    let closed = false
    let subscription: ManagedLiveSubscription | undefined

    void live
      .subscribe(
        { scope: runLiveScope(workspaceId, teamId) },
        {
          deliver: async event => {
            if (input.changed(event)) input.refresh([event])
          },
          deliverBatch: async events => {
            const changed = events.filter(input.changed)

            if (changed.length > 0) input.refresh(changed)
          },
          ping: async () => {}
        }
      )
      .then(managed => {
        if (closed) void managed.close()
        else {
          subscription = managed
          input.attached?.()
        }
      })
      .catch(() => undefined)

    onCleanup(() => {
      closed = true
      void subscription?.close()
    })
  })

  return { live: computed(() => live.isTransportReady.value) }
}

/** Calls `refresh` when a live change reaches one of `runIds`, or the status of a Run of one of `newRunsOf`'s Tasks. */
export function useRunLiveRefresh(input: {
  readonly workspaceId: Ref<string>
  readonly teamId: Ref<string | undefined>
  readonly runIds: Ref<readonly string[]>
  readonly newRunsOf?: Ref<readonly string[]>
  readonly refresh: (events: readonly RunLiveEvent[]) => void
  readonly attached?: () => void
}) {
  // Runners publish to the Workspace, which a Team's subscription does not hear.
  // The live runtime multiplexes identical scopes onto one server subscription, so this
  // reuses dashboard.vue's workspace stream instead of opening a duplicate subscription.
  useRunScopeLive({
    workspaceId: computed(() => (input.teamId.value === undefined ? '' : input.workspaceId.value)),
    teamId: computed(() => undefined),
    changed: isRunnerEligibilityChange,
    refresh: input.refresh
  })

  return useRunScopeLive({
    workspaceId: input.workspaceId,
    teamId: input.teamId,
    changed: event => isRunLiveChange(event, input.runIds.value, { newRunsOf: input.newRunsOf?.value ?? [] }),
    refresh: input.refresh,
    ...(input.attached === undefined ? undefined : { attached: input.attached })
  })
}
