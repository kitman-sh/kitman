import { RunChangeSignal } from '@kitman/application'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { LiveEventFanoutService } from './live-event-fanout.service'

/**
 * Run waits wake on this pod's live-event fanout: Run, Step and Question changes all append live events, and every
 * one, from any pod, reaches the fanout. One subscription serves every wait; a notification wakes the waits of its
 * Workspace.
 */
export const RunChangeSignalLive = Layer.effect(
  RunChangeSignal,
  Effect.gen(function* () {
    const fanout = yield* LiveEventFanoutService
    let sequence = 0
    const latest = new Map<string, number>()
    const waiting = new Map<string, Set<Deferred.Deferred<void>>>()

    const wake = (workspaceId: string) =>
      Effect.sync(() => {
        sequence += 1
        latest.set(workspaceId, sequence)

        for (const waiter of waiting.get(workspaceId) ?? []) Deferred.doneUnsafe(waiter, Effect.void)
        waiting.delete(workspaceId)
      })

    yield* Effect.acquireRelease(
      fanout.subscribe(notification => wake(notification.workspaceId)),
      subscription => Effect.ignore(subscription.dispose())
    )

    const changedSince = (workspaceId: string, mark: number) =>
      Effect.suspend(() => {
        if ((latest.get(workspaceId) ?? 0) > mark) return Effect.void
        const waiter = Deferred.makeUnsafe<void>()

        return Effect.acquireUseRelease(
          Effect.sync(() => {
            const waiters = waiting.get(workspaceId) ?? new Set()
            waiters.add(waiter)
            waiting.set(workspaceId, waiters)
          }),
          () => Deferred.await(waiter),
          () =>
            Effect.sync(() => {
              const waiters = waiting.get(workspaceId)
              waiters?.delete(waiter)

              if (waiters?.size === 0) waiting.delete(workspaceId)
            })
        )
      })

    return { mark: Effect.sync(() => sequence), changedSince }
  })
)
