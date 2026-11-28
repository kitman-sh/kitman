import type { LiveEvent, LiveScope } from '@kitman/core'
import type { LiveEventSink } from '@kitman/live'

/** The key every read fed by `scope` carries, so a scope whose cursor is lost can be read again in full. */
export const scopeKey = (scope: Extract<LiveScope, { readonly kind: 'workspace' | 'team' | 'user' }>) => {
  switch (scope.kind) {
    case 'workspace':
      return `workspace:${scope.workspaceId}`
    case 'team':
      return `team:${scope.teamId}`
    case 'user':
      return `inbox:${scope.userId}`
  }
}

/** How long a burst of events is gathered before its keys are invalidated, once each. */
const burstMs = 50

/** A live sink that invalidates the keys events carry (ADR-0056); lists are read again, never patched. */
export const liveInvalidationSink = (input: {
  readonly scope: Parameters<typeof scopeKey>[0]
  readonly invalidate: (keys: readonly string[]) => void
}): LiveEventSink & { readonly reset: () => Promise<void>; readonly dispose: () => void } => {
  const pending = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | undefined

  const flush = () => {
    timer = undefined
    const keys = [...pending]
    pending.clear()

    if (keys.length > 0) input.invalidate(keys)
  }

  const add = (keys: readonly string[]) => {
    for (const key of keys) pending.add(key)

    if (pending.size > 0) timer ??= setTimeout(flush, burstMs)
  }

  const deliver = async (event: LiveEvent) => add(event.keys ?? [])

  return {
    deliver,
    deliverBatch: async events => {
      for (const event of events) await deliver(event)
    },
    ping: async () => undefined,
    reset: async () => add([scopeKey(input.scope)]),
    dispose: () => clearTimeout(timer)
  }
}
