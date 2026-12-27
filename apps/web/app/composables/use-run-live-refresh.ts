import { type AsyncResult, type Atom, injectRegistry, useAtomValue } from '@effect/atom-vue'
import type { LiveScope } from '@kitman/core'
import type { ManagedLiveSubscription } from '@kitman/live'
import type { Ref } from 'vue'
import { isRunLiveChange, isRunnerEligibilityChange, runLiveScope } from '~/utils/run-timeline'

type RunLiveEvent = Parameters<typeof isRunLiveChange>[0]

/** Reads the page's `atom` again for a change, in turn as `taggedWith` does. */
export function useReadInTurn<A, E>(atom: () => Atom.Atom<AsyncResult.AsyncResult<A, E>>) {
  const registry = injectRegistry()
  const read = useAtomValue(atom)
  const due = ref(false)

  watchEffect(() => {
    if (!due.value || read.value.waiting) return

    due.value = false
    registry.refresh(atom())
  })

  return () => {
    due.value = true
  }
}

/** The same for the queries on the page that match `filters`. */
export function useRefetchInTurn() {
  const client = useQueryClient()

  return async (filters: { readonly queryKey: readonly unknown[]; readonly exact?: boolean }) => {
    await client.refetchQueries({ ...filters, fetchStatus: 'fetching' }, { cancelRefetch: false })
    await client.invalidateQueries(filters, { cancelRefetch: false })
  }
}

/**
 * Calls `refresh` for every event, also while the page still reads for the one before, so it reads in turn: with
 * `useReadInTurn` or `useRefetchInTurn`. A subscription starts at the head, so `attached` reads what changed before it. When
 * the subscription missed something, the same is read again, or `refresh` is called without an event.
 */
export function useScopeLive(input: {
  readonly workspaceId: Ref<string>
  /** Follows nothing while undefined. */
  readonly scope: () => LiveScope | undefined
  readonly changed: (event: RunLiveEvent) => boolean
  readonly refresh: (events: readonly RunLiveEvent[]) => void
  readonly attached?: () => void
}) {
  const live = useKitmanLive()

  watchEffect(() => {
    if (input.workspaceId.value) void live.connect({ workspaceId: input.workspaceId.value }).catch(() => undefined)
  })

  watchEffect(onCleanup => {
    const scope = input.scope()

    if (!live.isTransportReady.value || !input.workspaceId.value || scope === undefined) return
    let closed = false
    let subscription: ManagedLiveSubscription | undefined

    void live
      .subscribe(
        { scope },
        {
          deliver: async event => {
            if (input.changed(event)) input.refresh([event])
          },
          deliverBatch: async events => {
            const changed = events.filter(input.changed)

            if (changed.length > 0) input.refresh(changed)
          },
          ping: async () => {},
          reset: async () => (input.attached === undefined ? input.refresh([]) : input.attached())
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

/** Follows a Team's Runs, or the Workspace's without one. */
export function useRunScopeLive({
  teamId,
  ...input
}: Omit<Parameters<typeof useScopeLive>[0], 'scope'> & { readonly teamId: Ref<string | undefined> }) {
  return useScopeLive({ ...input, scope: () => runLiveScope(input.workspaceId.value, teamId.value) })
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
