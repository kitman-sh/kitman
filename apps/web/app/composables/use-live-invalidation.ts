import { useAtomSet } from '@effect/atom-vue'
import type { LiveScope } from '@kitman/core'
import type { ManagedLiveSubscription } from '@kitman/live'
import type { Ref } from 'vue'
import { invalidateKeysAtom } from '~/utils/kitman-atoms'
import { liveInvalidationSink } from '~/utils/live-invalidation'

type InvalidatingScope = Extract<LiveScope, { readonly kind: 'workspace' | 'user' }>

/** Keeps every atom read in the Workspace, and the person's Inbox, live: each event's keys are read again (ADR-0056). */
export function useLiveInvalidation(workspaceId: Readonly<Ref<string>>, userId: Readonly<Ref<string | undefined>>) {
  const live = useKitmanLive()
  const invalidate = useAtomSet(() => invalidateKeysAtom)

  watchEffect(() => {
    if (workspaceId.value) void live.connect({ workspaceId: workspaceId.value }).catch(() => undefined)
  })

  const follow = (scope: InvalidatingScope) => {
    const sink = liveInvalidationSink({ scope, invalidate: keys => invalidate(keys) })

    let closed = false
    let subscription: ManagedLiveSubscription | undefined

    void live
      .subscribe({ scope }, sink)
      .then(managed => {
        if (closed) void managed.close()
        else subscription = managed
      })
      .catch(() => undefined)

    return () => {
      closed = true
      sink.dispose()
      void subscription?.close()
    }
  }

  watch(
    [live.isTransportReady, workspaceId, userId],
    ([ready, workspace, user], _, onCleanup) => {
      if (!ready || !workspace) return

      const stops = [
        follow({ kind: 'workspace', workspaceId: workspace }),
        ...(user === undefined ? [] : [follow({ kind: 'user', workspaceId: workspace, userId: user })])
      ]

      onCleanup(() => {
        for (const stop of stops) stop()
      })
    },
    { immediate: true }
  )
}
