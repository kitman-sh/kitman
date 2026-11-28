import { describe, expect, it } from '@effect/vitest'
import { RunChangeSignal } from '@kitman/application'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import {
  LiveEventFanoutNoop,
  LiveEventFanoutService,
  type LiveEventFanoutNotification
} from './live-event-fanout.service'
import { RunChangeSignalLive } from './run-change-signal'

describe('RunChangeSignalLive', () => {
  it.effect('wakes a wait on its Workspace’s next live event, and at once on one that came after its mark', () =>
    Effect.gen(function* () {
      let notify: ((notification: LiveEventFanoutNotification) => Effect.Effect<void, Error>) | undefined

      const fanout = Layer.effect(
        LiveEventFanoutService,
        Effect.gen(function* () {
          const noop = yield* LiveEventFanoutService

          return LiveEventFanoutService.of({
            ...noop,
            subscribe: handler =>
              Effect.sync(() => {
                notify = handler

                return { dispose: () => Effect.void }
              })
          })
        })
      ).pipe(Layer.provide(LiveEventFanoutNoop))

      yield* Effect.gen(function* () {
        const signal = yield* RunChangeSignal
        const event = (workspaceId: string) => notify?.({ eventId: 'event', workspaceId }) ?? Effect.die('no fanout')

        const mark = yield* signal.mark
        const waiting = yield* Effect.forkChild(signal.changedSince('ws_1', mark))

        for (let tick = 0; tick < 20; tick += 1) yield* Effect.yieldNow
        yield* event('ws_2')

        for (let tick = 0; tick < 20; tick += 1) yield* Effect.yieldNow
        expect(waiting.pollUnsafe()).toBeUndefined()

        yield* event('ws_1')
        yield* Fiber.join(waiting)

        // A change between the wait's read and its wait counts.
        const before = yield* signal.mark
        yield* event('ws_1')
        expect(Option.isSome(yield* signal.changedSince('ws_1', before).pipe(Effect.timeoutOption(0)))).toBe(true)
      }).pipe(Effect.provide(RunChangeSignalLive.pipe(Layer.provide(fanout))))
    })
  )
})
